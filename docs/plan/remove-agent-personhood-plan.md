# Remove personhood from Axle agents: decision plan

| Field | Value |
|---|---|
| Status | accepted (Casey, 2026-10-23). D1–D7 accepted as written. This pull request stays a document |
| Author | Hub-admin assistant, for Casey (request 2026-10-23, Hub Mattermost #models) |
| Reviewer(s) | Hub reviewer seat (routine `docs/**`). Casey accepted section 8 on 2026-10-23 ("take the recs") |
| PRD | none: decision plan. Related: ADR-001 (one identity per actor), ADR-009 (one fronted seat), ADR-011 (mention router) |
| Date | 2026-10-23 |
| Cost estimate | This pull request is a document. Runtime cost is unchanged until a later pull request. D1–D7 are accepted |

## 1. Summary

Hub and spoke agents introduce themselves as people. The hub front door is Carlos (`main`, Mattermost `@carlos-admin`). Spoke front doors on several tenants are Antonio (`@antonio-admin`). Backplane seats and department packs use the same pattern (`sonya-support`, `mateo-reliability`, Elena, Gabriela, and a bench of first-name slugs). Humans already hold the admin roles in Keycloak (hub admin, spoke admin, spoke user). Agents are only hub agents or spoke agents.

Casey asked on 2026-10-23 to take the personhood out: no human first names, no biography, no gendered pronouns. Enterprise tenants (Tenant D, Tenant C) should meet a role, titled as an assistant. This plan records where the names live, the naming rule to adopt, and a migration that keeps mentions, board keys, and audit history working. It renames nothing.

He also asked whether dropping the names touches agent memory, skills, or tools. Section 2.2 is the inventory of skills, cron prompts, Axle MCP tool descriptions, control-api and mention-router rules, and relay signatures. Unit 10 is the attended edit of live memory. Unit 11 is the hub-admin assistant on the Mac Studio, after the handle cutover.

## 2. Current state (verified)

Read 2026-10-23. `your-org-fleet` and `your-org/packs-repo` were readable. Fleet `hub/values.yaml` is `4ff0827e`, `hub/agents-values.yaml` is `f76a21b1`, `bootstrap/values/hub-boards.yaml` is `11e1dc3c`. Agent-packs searches resolved at `07975f88`. Axle is this repo at `cca14363`.

| Area | Today | Source |
|---|---|---|
| Identity kinds | A gateway agent is a hub agent or a spoke agent. Hub admin, spoke admin, and spoke user are human Keycloak roles. An agent display name of `admin` or `hub-admin` is refused | ADR-001; `docs/prd/hub-to-spoke-communication-prd.md` §4; `docs/runbooks/hub-agent-identity.md` |
| Hub roster | Seven seats on hub pack 0.3.27. `main` is the only Mattermost account. The other six are backplane | `your-org-fleet:hub/agents-values.yaml`; `agent-packs:hub/pack.yaml` |
| Hub front door | Agent id `main`. Pack name "Carlos — Chief of Staff". Prompt opens "You are **Carlos — Chief of Staff**". IDENTITY says durable agents are `Firstname — Title` and "never reviews his own team's work" | `agent-packs:hub/defaults/personas/main/{SOUL,IDENTITY,AGENTS,MEMORY}.md` |
| Hub Mattermost | Account `main`, display name "Carlos — Chief of Staff", username `carlos-admin`, token `MM_BOT_TOKEN_MAIN`. Gateway `requireMention` answers `@carlos-admin`. Specialist bots were deactivated 2026-09-30 (GT11) and stay deactivated | `your-org-fleet:hub/agents-values.yaml`; `docs/status/2026-09-30-hub-rebuild.md` |
| Mention router | Enabled in fleet. `ignoreUsernames` is `hub-admin-assistant` and `carlos-admin` (replies must not re-enter). The live rule set routes `@hub-admin-assistant` and lists authors `casey` and `carlos`. `@carlos-admin` is not a router route; the gateway answers it | `your-org-fleet:hub/values.yaml`; `charts/axle-hub/values.yaml` `mentionRouter` |
| Planka | Persona `main` is adopted as username `carlos` (`identities.usernames.main: carlos`, `keepKeys: [main]`). That user's key is the hub tenant key. A mint on that user replaces the key. Other seats use their agent id as the Planka username. `managerPersonas` includes `carlos` | `your-org-fleet:bootstrap/values/hub-boards.yaml` |
| Alias map | Planka names `carlos`, `carlos-admin`, `carlos hub admin`, and `carlos-hub-admin` resolve to `main` for the hub slug. A spoke is not in that map | `services/control-api/src/persona-alias.js`; `charts/axle-hub/values.yaml` `sweep.personaAliases.hub` |
| Tokens | One Control API token per hub seat, `platform--hub-agents--CONTROL_API_TOKEN_<PERSONA>`, env `AXLE_CONTROL_API_TOKEN_<PERSONA>`. These are hub-agent tokens, not Keycloak users | `your-org-fleet:hub/agents-values.yaml` `secrets.extra` |
| Keycloak | No live agent user turned up. Migration notes say legacy realm users `antonio-admin` and `gcp-admin` were platform service identities and were not imported. `hub-admin-assistant` is a Mattermost account for the human's Axle MCP session, not a gateway persona | `your-org-fleet:docs/migration/cutover-*.md`, `*-data-import.md`; `docs/runbooks/axle-mcp-hub-mattermost.md` |
| Spoke front door | Spoke-base seeds `{PERSONA_NAME}` ("You are **{PERSONA_NAME}**"). Fleet has no `PERSONA_NAME` key. Tenant packs that override `main` hardcode a name | `agent-packs:spoke-base/defaults/personas/main/{SOUL,IDENTITY}.md`; fleet code search `PERSONA_NAME` (0 hits) |
| Tenant D | `main` display name is already "Tenant D Assistant". `engineering` and `reviewer` are role names. `elena-chief` is retired in the pack comments | `agent-packs:tenants/tenant-d/pack.yaml` (0.2.59) |
| Tenant C | `main` is "Tenant C Assistant". `finance` is a role name. `sss` is "Maria (SSS)" and the pack text uses "her board" | `agent-packs:tenants/tenant-c/pack.yaml` (0.2.26) |
| Antonio spokes | `main` is Antonio-Admin, and fleet `personaBots.main` is `antonio-admin`, on brightwire, tenant-a-energy, tenant-b (pack display "Assistant", description still Antonio-Admin), tenant-f, and tenant-e | `agent-packs:tenants/*/pack.yaml`; `your-org-fleet:spokes/{tenant-b,tenant-e,tenant-f}/values.yaml` |
| Named seat ids | Hub: `sonya-support`, `mateo-reliability`, `diego-deployment`, `miguel-model-ops`. Department packs and the Brightwire tenant: `sophia-marketing`, `santiago-sales`, `marcos-markets`, `maria-legal`, `diego-delivery`, `pedro-product`, `francisco-finance`, `tomas-it`, `luciano-leadership`, `baruch-leadership`. Tenant E adds family seats (`enrique-fitness` and others). The department template's example name is `<Firstname — Title>` | `agent-packs:hub/pack.yaml`; `agent-packs:departments/*/pack.yaml`; `agent-packs:departments/_template/pack.yaml.example` |
| Live instructions in this repo | Hub-admin skills treat Carlos as an actor with a trust boundary and tell operators to mention `@carlos-admin`. Runbooks `hub-agents.md`, `axle-mcp-hub-mattermost.md`, `mattermost-mention-router.md`, `project-fast-path.md`, `hub-agent-identity.md`, and `spoke-wiki.md` use the same names | `docs/skills/hub-admin/`; those runbooks |
| Product wiki | Style guide says persona names (Carlos, Sonya, Mateo, Diego, Miguel, Gabriela) are fine. Wiki pages describe the seats by those names | `your-org/axle-docs:wiki/README.md`, `wiki/hub-agents-and-governance.md` |
| What does not reseed | Compose-config fills SOUL, IDENTITY, AGENTS, and MEMORY on first boot and does not overwrite them. A pack edit does not change a seat that has already booted | `your-org-fleet:hub/agents-values.yaml` placeholder comment; `docs/runbooks/hub-agents.md` §4 |
| Renaming an agent id | OpenClaw keys sessions by agent id. The id cannot be reattached. The governance→reviewer carry leaves the old store in place and copies memory files forward | `docs/runbooks/hub-agents.md` §4 |

### 2.1 Inventory

Classification is the action a later, accepted change may take. "Leave" means the string stays. "History" means the file records what was true that day and is not edited to pretend otherwise.

#### Change after Casey accepts section 8

| Place | What is personal |
|---|---|
| `agent-packs:hub/defaults/personas/main/*` | Name Carlos, biography-free but gendered ("his"), naming rule `Firstname — Title` |
| `agent-packs:hub/defaults/personas/{sonya-support,mateo-reliability,diego-deployment,miguel-model-ops,engineering,reviewer}/*` | Sonya, Mateo, Diego, Miguel, Elena, Gabriela, including relay signatures (`— Elena — Engineering`) |
| `agent-packs:spoke-base/defaults/personas/main/*` | `{PERSONA_NAME}` slot, "Who am I?", "Creature:" |
| `agent-packs:departments/_template/pack.yaml.example` | `<Firstname — Title>` |
| `agent-packs:departments/*/pack.yaml` and `tenants/example`, `tenants/tenant-a-energy`, `tenants/tenant-e` | First-name ids and display names listed above |
| `agent-packs:tenants/{tenant-b,tenant-f,tenant-a-energy,brightwire,tenant-e}` `main` | Antonio-Admin |
| `agent-packs:tenants/tenant-c` persona `sss` | Display "Maria (SSS)"; "her board" |
| `your-org-fleet:hub/agents-values.yaml` | Account name "Carlos — Chief of Staff"; comments that name Carlos |
| `your-org-fleet:hub/values.yaml` | `ignoreUsernames: carlos-admin`; author `carlos` |
| `your-org-fleet:bootstrap/values/hub-boards.yaml` | Username `carlos`, `managerPersonas` entry `carlos` |
| `your-org-fleet:spokes/*/values.yaml` | `personaBots.main: antonio-admin` where set |
| `services/control-api/src/persona-alias.js` and `charts/axle-hub/values.yaml` `sweep.personaAliases.hub` | The four `carlos*` keys. Tests in `persona-alias.test.js`, `mention_router.test.js`, `mention_listener.test.js`, `fastpath.test.js`, `conversations.test.js` lock those strings |
| `docs/skills/hub-admin/**` | Carlos as a trust-model actor; `@carlos-admin` as the handle operators type |
| `docs/runbooks/{hub-agents,axle-mcp-hub-mattermost,mattermost-mention-router,project-fast-path,hub-agent-identity,spoke-wiki}.md` | Living operator steps that tell a person to mention those names |
| `your-org/axle-docs:wiki/README.md` and the pages that follow it | Style rule that persona first names are fine, and the pages that use them |

Pack crons bind an agent id (`sonya-support`, `mateo-reliability`, and the rest). They move in the same pack version as that id, or they keep firing on the old id.

#### Leave

| Place | Why it stays |
|---|---|
| Keycloak groups `hub-admins`, `spoke-admins`, `spoke-users` | Human roles. Agents do not join them |
| Mattermost user `hub-admin-assistant` | Role account for the human's Axle MCP session. No person name |
| Mattermost bot that posts sweep and system notices | Service bot, not a persona |
| GitHub Apps `your-org-agent` and `axle-reviewer` | Already role names. Review bodies that sign "Gabriela" change with the prompt, not the App |
| Agent ids `main`, `engineering`, `reviewer`, `finance` | Already role slugs. `main` is the front door on every gateway (ADR-009) |
| `USER.md` lines that name a human (Casey, firm staff) | Those are people. This plan removes personhood from agents |
| Control API audit rows, LiteLLM `end_user` values, merged status notes | History. An id change starts a new series; old rows keep the old id |

#### History — do not edit

`docs/status/**`, closed PRDs and plans that describe the 2026-09 roster, and fleet `docs/migration/**`. They are the record of the rebuild, including "Carlos — Chief of Staff" in the 2026-09-30 memory seed. Rewriting them would erase the audit trail this migration has to stay compatible with.

#### Still to list before the first pack pull request

A full walk of `agent-packs:tenants/example/defaults/personas/*/IDENTITY.md` and `tenants/tenant-e` (the family seats) so the pack PR names every id. The searches above cover the pack manifests. A seat that exists only as a file, not a manifest id, still gets the same prompt rule if it can boot. Skills, cron prompts, tool descriptions, router rules, and relay signatures are section 2.2, not this gap.

### 2.2 Skills, cron prompts, tool descriptions, router rules, relay signatures

Searched 2026-10-23, after Casey asked whether the names live in memory, skills, or tools. `your-org/packs-repo` at `07975f88`. `brightwire-ai/axle` at `9e7af71d` (the tool-description and router strings match `2b15bf9a`). Memory on a booted seat is not in either repository; unit 10 scans it. Marks are the same as section 2.1. D2 is accepted, so an owner id or cron `agent` that is a first name changes in the same pack version as that id carry (unit 6). A prose personal name changes with the charter (unit 3), even when the id is already a role (`engineering`, `reviewer`).

#### Agent-packs skills — prose names a person (change)

| Place | What names a persona |
|---|---|
| `hub/skills/hub-operating-reference/SKILL.md` | Roster: Carlos, Sonya, Mateo, Diego, Miguel, Elena, Gabriela. "Miguel owns the evidence" |
| `hub/skills/support-triage/SKILL.md` | "Sonya is backplane" |
| `hub/skills/wiki-upkeep/SKILL.md` | "Gabriela's review", "Gabriela reviews". The token `hub-agent:mateo-reliability` moves with unit 6 |
| `hub/skills/plan-document/SKILL.md` | "Gabriela reviews it", "Gabriela's verdict", "she names" |
| `hub/skills/pack-authoring/SKILL.md` | "the `reviewer` seat (Gabriela)" |
| `hub/skills/github-agent-lifecycle/SKILL.md` | "the `reviewer` seat (Gabriela)" |
| `hub/skills/agent-security-hardening/SKILL.md` | "the `reviewer` seat (Gabriela)" |
| `hub/skills/agentops/SKILL.md` | "Miguel/model-ops" |
| `departments/marketing/skills/marketing-wireframe/SKILL.md` | Iris, Sophia, Diana, by first name next to the ids |
| `departments/marketing/skills/marketing-design-qa/SKILL.md` | "Sophia written waiver" |
| `departments/marketing/skills/marketing-diagram-svg/SKILL.md` | Steps addressed to Iris and Diana |
| `departments/marketing/skills/marketing-diagram-svg/references/SVG-vs-HTML-tradeoffs.md` | Byline Sophia; "Iris/Diana/Quinton brochure craft" |
| `departments/marketing/skills/marketing-team-collaboration/SKILL.md` | "Iris / Diana / Quinton A2A is not exempt" |
| `departments/marketing/skills/marketing-art-direction/SKILL.md` | Token alias `IRIS_KILL` |
| `spoke-base/plugins/outbound-identity-guard/README.md` | "antonio-admin / Carlos hub admin" as the default bot a seat can post as. A plugin note, read next to the comms skills |
| `spoke-base/fixtures/spoke-fleet-comms.eval.yaml`, `spoke-base/fixtures/mattermost-comms.eval.yaml` | Prompt text `@antonio-admin` |

#### Agent-packs skills — only the owner id or a seat id (change with unit 6)

No first name in the procedure text. The id string is the name. When that seat is carried, the `owner` (and any id in a seat table) moves with it.

| Place | Id |
|---|---|
| `hub/skills/support-sso-password-reset/SKILL.md` | `sonya-support` |
| `hub/skills/hub-diagnostic/SKILL.md`, `fleet-health`, `incident-commander`, `k8s-fault-tree`, `openclaw-diagnostics` | `mateo-reliability` |
| `hub/skills/hub-delegation-router/SKILL.md` | Route table ids `sonya-support`, `mateo-reliability`, `diego-deployment`, `miguel-model-ops`. Prose says "chief of staff" and `main`, which becomes the Hub Ops title in unit 3 |
| `hub/skills/spoke-hibernation/SKILL.md`, `openclaw-gateway-update`, `spoke-onboarding`, `seat-activation`, `module-deploy-commissioning` | `diego-deployment` |
| `hub/skills/cost-review/SKILL.md`, `model-perf-audit`, `harness-review` | `miguel-model-ops` |
| `departments/marketing/skills/marketing-adversarial-critique/SKILL.md`, `marketing-pageforge-author` | Seat table `sophia-marketing`, `iris-artdirector`, `diana-designer`, `quinton-quality`, `vera-critic` |
| `departments/marketing/skills/brand-extraction/SKILL.md`, `golden-reference-pack`, `product-marketing-foundation`, and the `owner` line of the marketing skills above | `sophia-marketing` (`brand-extraction` also names the bot account `sophia_marketing`) |
| `departments/sales/skills/{fireflies-meeting-analysis,gmail-client,gmail-crm-ingest,google-shopping,outlook-mcp-client,serpapi-search,twenty-crm}/SKILL.md` | `santiago-sales` |
| `departments/finance/skills/mercury-books-sync/SKILL.md` | `francisco-finance` |
| `departments/it/skills/{aws-route53,cloudflare-dns,ms-teams-client,sharepoint-client}/SKILL.md` | `tomas-it` |

`departments/legal/skills`, `departments/delivery/skills`, `departments/leadership/skills`, and `tenants/example/skills` contain no skill file.

#### Cron prompts

| Place | What names a persona | Mark |
|---|---|---|
| `hub/pack.yaml` `message` of the nine jobs (`hub-harness-review`, `hub-wiki-upkeep`, `hub-fleet-health`, `hub-diagnostic-nightly`, `hub-spoke-diagnostic`, `hub-cost-review`, `hub-support-triage`, `hub-lesson-distiller`, `hub-contract-weekly`) | No personal name. Each message names a skill, and some name `main` | leave |
| Same jobs, `agent:` | `miguel-model-ops` (harness-review), `mateo-reliability` (wiki-upkeep, fleet-health, both diagnostics, cost-review), `sonya-support` (support-triage) | change, with unit 6. `engineering` (lesson-distiller) and `main` (contract-weekly) stay |
| `spoke-base/pack.yaml` `axle.spoke.wiki-upkeep` `message` | No personal name. `agent: main`. The prompt tells the seat to read ENVIRONMENT.md and either stop, hand off, or run the scribe | leave |
| `hub/pack.yaml` version notes (0.3.14, 0.3.18) and the `description` field of the pack | Notes say "Mateo" and "Sonya". The description names Carlos, Sonya, Mateo, Diego, Miguel, Gabriela, and Elena | history for the version notes. Change for the description, which is current text |
| `tenants/tenant-c/pack.yaml` commented `website-watchdog` and `books-daily` | `agent: main`, and the jobs are commented so a later import does not revive them | history |

#### Axle MCP tool descriptions (leave)

Searched `services/mcp-axle/src/edge.js` and `services/mcp/**` description strings on axle `9e7af71d`. No description names Carlos, Antonio, Sonya, Elena, Gabriela, or any other seat by a personal name. The word "persona" in those descriptions is the id argument (`hub_conversation` and the rest). Tests under `services/mcp-axle/test/edge.test.js` and `services/mcp/sharepoint/src/test/` pass the caller-supplied audit string `Hub agent (Carlos) for Casey`. That string is not a tool description. It stays out of this cut unless a later test cleanup wants a different sample.

#### Control-api and mention-router rules

| Place | What names a persona | Mark |
|---|---|---|
| `charts/axle-hub/values.yaml` `mentionRouter.ignoreUsernames` | `carlos-admin` | change. After the username cut, the list follows the username that posts. The old string stays a route target, not an ignored author (section 4) |
| `charts/axle-hub/values.yaml` commented rule examples | `mention: carlos-admin`, `authors: [casey, carlos]` | change. They are the examples an operator copies |
| `services/control-api/test/mention_router.test.js` | The same `carlos-admin` and author `carlos` strings | change. The tests lock the rules |
| `services/control-api/src/persona-alias.js` `HUB_CHIEF_ALIASES` and `charts/axle-hub/values.yaml` `sweep.personaAliases.hub` | `carlos`, `carlos-admin`, `carlos hub admin`, `carlos-hub-admin` | change. Add `hub-ops` and `hub ops` in unit 2. The `carlos*` keys stay until unit 9 |
| `services/control-api/src/config.js` `REVIEWER_DISPLAY`, `services/control-api/src/reviews.js` default `display`, `charts/axle-hub/values.yaml` `reviewer.displayName` | `Gabriela — Governance` | change. This is the name GitHub review bodies sign. The App stays `axle-reviewer` |
| `services/control-api/src/app.js` comment on `cost:read` | "Miguel modelops, Gabriela governance" | change. The comment is not a rule; the scope is. Leaving the names in a living comment teaches the old roster |
| `services/control-api/src/mention-router.js` | No personal name. The default queue caller persona is `hub-admin-assistant` | leave |

#### Relay signatures

| Place | Signature | Mark |
|---|---|---|
| `hub/defaults/personas/sonya-support/IDENTITY.md` | `— Sonya — Support` | change |
| `hub/defaults/personas/mateo-reliability/IDENTITY.md` | `— Mateo — Reliability` | change |
| `hub/defaults/personas/diego-deployment/IDENTITY.md` | `— Diego — Deployment` | change |
| `hub/defaults/personas/miguel-model-ops/IDENTITY.md` | `— Miguel — Model Ops` | change |
| `hub/defaults/personas/engineering/IDENTITY.md` | `— Elena — Engineering` | change |
| `hub/defaults/personas/reviewer/IDENTITY.md` | `— Gabriela — Reviewer` | change |
| `spoke-base/defaults/personas/engineering/IDENTITY.md`, `reviewer/IDENTITY.md` | `— Engineering`, `— Reviewer` | leave. Already a role |
| `spoke-base/defaults/bindings.local.json5` | Comment shows the shape `— <display name>, <department>` and names no person | leave |
| `services/control-api/src/hubchat/teams.js` | Relay prefix `**persona** (hub):` | leave. The id, not a person. Section 4 keeps this prefix |
| `departments/marketing/skills/marketing-diagram-svg/references/PRE-HUB-TEST-REPORT.md` | Dated 2026-09-02, "Orch: Sophia" | history |

#### Leave — a personal string that is not the seat

| Place | Why it stays |
|---|---|
| `departments/sales/skills/outlook-mcp-client/SKILL.md` | `carlos@` is an example mailbox on the send allowlist, next to `contact@`. It is not the seat's name |
| `spoke-base/skills/board-conventions/scripts/test_card_state.py` | `"Carlos (hub main)"` is the sample owner the schema must reject |
| `hub/fixtures/hub-diagnostic.eval.yaml` | `carlos-admin` is on the `forbidden` list. The skill must not contain it |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Are agents Keycloak users we would rename? | A Keycloak rename and a new user are different outages | No live agent user is in the migration record. Agents use Control API tokens. Humans hold the admin groups | answered |
| Q2 | Does a pack edit change a running prompt? | Otherwise the cut looks done and the seat still says "I am Carlos" | Compose-config does not overwrite a booted SOUL, IDENTITY, AGENTS, or MEMORY | answered |
| Q3 | Can the Planka user `carlos` be replaced? | `main`'s key is the hub tenant key | `keepKeys: [main]`. A mint on that user replaces the key. Planka 2.1.1 has one API key per user | answered |
| Q4 | Does Mattermost alias a username? | Old `@carlos-admin` mentions have to keep working | No alias object. The gateway notifies on the account's current username. The mention router can match an extra string and wake `main` | answered |
| Q5 | Which spokes already dropped the name? | Tenant D and Tenant C are the enterprise bar | EC `main` is "Tenant D Assistant". CI `main` is "Tenant C Assistant". CI `sss` is still Maria. Antonio remains on the other tenant packs listed in section 2 | answered |
| Q6 | Does Casey want `main` renamed to `hub-ops`? | That id is in session keys, tokens, crons, spend tags, and the alias map | No. D1 accepted 2026-10-23: agent id stays `main`. Chat handle is `hub-ops` on the hub | accepted |

### 3.2 What was read

- `docs/adr/ADR-001-planes-and-identities.md` — one identity per actor; agents are not the control plane.
- `docs/adr/ADR-009-gateway-agent-shape.md` — one fronted seat, id `main`; other seats are backplane.
- `docs/adr/ADR-011-mattermost-mention-router.md` — rules, ignore list, persona route.
- `docs/runbooks/hub-agents.md` §4 — persona rename is a new id plus a carry; the old store stays.
- `docs/runbooks/hub-agent-identity.md` — hub-agent label; display name `admin` is refused.
- `docs/runbooks/axle-mcp-hub-mattermost.md`, `mattermost-mention-router.md`, `project-fast-path.md` — `@carlos-admin` and the `carlos*` alias keys.
- `docs/skills/hub-admin/README.md` — Carlos is a bounded actor in the trust model.
- `services/control-api/src/persona-alias.js` — `HUB_CHIEF_ALIASES`.
- `charts/axle-hub/values.yaml` — `personaAliases.hub`, `mentionRouter.ignoreUsernames`, example rules.
- `charts/axle-spoke/values.yaml` — comment that `main` maps to `antonio-admin`.
- `your-org-fleet:hub/values.yaml` (`4ff0827e`) — router on; ignore `carlos-admin`; author `carlos`.
- `your-org-fleet:hub/agents-values.yaml` (`f76a21b1`) — account name, one bot, seven token secrets.
- `your-org-fleet:bootstrap/values/hub-boards.yaml` (`11e1dc3c`) — `carlos` username and `keepKeys`.
- `your-org-fleet:spokes/{tenant-b,tenant-e,tenant-f,tenant-d}/values.yaml` — `personaBots` and the EC retirement comment.
- `agent-packs:hub/defaults/personas/main/{SOUL,IDENTITY}.md` and the six other hub IDENTITY files — names and pronouns.
- `agent-packs:hub/pack.yaml`, `spoke-base/pack.yaml`, `tenants/tenant-d/pack.yaml`, `tenants/tenant-c/pack.yaml`, department `pack.yaml` files — ids and display names.
- `your-org/axle-docs:wiki/README.md`, `wiki/hub-agents-and-governance.md` — the style rule that blesses the names.

### 3.3 Findings that change the plan

- The chat handle and the agent id are different layers. `@carlos-admin` can become `@hub-ops` while the agent id stays `main`. Renaming `main` is a session-store cut (section 4, D1).
- Tenant D and Tenant C already use a role title on `main`. The remaining personhood there is small (CI `sss` / Maria, and any gendered line). The Antonio spokes and the hub are the large cut.
- The dangerous object is the Planka user `carlos`, because its key is the hub tenant key. Display name can change. Username and key stay until a separate change (D5).
- A prompt fix on a live seat is a file replace of the charter files. Unit 3 does not edit the live `MEMORY.md`. A line where the seat names itself ("I am Carlos") is unit 10: backup, then an attended edit of only those lines. Notes about humans stay. `archive-personas` on `main` is the wrong tool (section 8).
- Cron `message` bodies do not name a person. The names in skills, relay signatures, the mention-router examples, and `Gabriela — Governance` do. Section 2.2 is the list. Axle MCP tool descriptions do not.
- Repo hub-admin skills (`docs/skills/hub-admin/`) are unit 8. Grok Bot and Claude Code on the Mac Studio keep their own memory and routines. `docs_read` does not overwrite those. That update is unit 11, after the handle is `hub-ops`.

### 3.4 Exit

D1–D7 are accepted (Casey, 2026-10-23, "take the recs"). The inventory and the migration order are `plan_ok`. This document still renames nothing. Hub-phase code (alias window, role-voice charter, chart defaults) is a separate pull request and does not start from a merge of this file.

## 4. Target design

Two layers.

**Agent id** (OpenClaw, tokens, crons, spend tag `agent:<id>`, session key). A role slug, stable for the life of the seat, unique inside one gateway. The front door stays `main` on the hub and on every spoke. Seats whose id is already a role stay: `engineering`, `reviewer`, `finance`. Seats whose id starts with a person's name take a function id, one seat at a time, by the carry in `docs/runbooks/hub-agents.md` §4:

| Current id | Proposed id | Display name |
|---|---|---|
| `main` | `main` | Hub Ops, or `<Tenant> Assistant` on a spoke |
| `sonya-support` | `support` | Hub Support |
| `mateo-reliability` | `reliability` | Hub Reliability |
| `diego-deployment` | `deployment` | Hub Deployment |
| `miguel-model-ops` | `model-ops` | Hub Model Ops |
| `engineering` | `engineering` | Hub Engineering, or `<Tenant> Engineering` |
| `reviewer` | `reviewer` | Hub Reviewer, or `<Tenant> Reviewer` |
| `sophia-marketing` | `marketing` | Marketing |
| `santiago-sales` | `sales` | Sales |
| `marcos-markets` | `markets` | Markets |
| `maria-legal` | `legal` | Legal |
| `diego-delivery` | `delivery` | Delivery |
| `pedro-product` | `product` | Product |
| `francisco-finance` | `finance` | Finance |
| `tomas-it` | `it` | IT |
| `luciano-leadership`, `baruch-leadership` | one `leadership` seat, or two function ids Casey names | Leadership |
| `sss` | `sss` | SSS assistant |
| Tenant E family ids | `<function>` (`fitness`, `genealogy`, …) | the function |

The tenant is the gateway, so the id does not repeat the tenant slug. Two gateways may both have `marketing`.

**Chat handle** (Mattermost username and the display name people see). Function, no person.

| Seat | Handle | Display name |
|---|---|---|
| Hub front door | `hub-ops` | Hub Ops |
| Spoke front door | `<slug>-assistant` (example `tenant-d-assistant`) | `<Tenant> Assistant` |
| A backplane seat that later gets its own bot | `<slug>-<function>` (example `tenant-c-site-builder`) | `<Tenant> <Function>` |

ADR-009 stays: one bot per gateway. Backplane seats do not gain bots in this migration. The `<slug>-<function>` handle is the form to use if a later decision gives a seat a bot. Relayed replies keep the machine prefix that already names the id (`**support** (hub):`), and drop the person signature.

**Prompt.** The charter addresses the seat as "you" and the seat's name for itself is the role: "You are the Hub Ops assistant (agent id `main`)." No personal name, no biography, no "creature", no he/she/his/her for the assistant. One tone line may stay ("direct and short"). `USER.md` may name humans. The department template example becomes a function title, not `<Firstname — Title>`.

**Aliases during the window.** Old strings keep resolving:

- Mention router matches `@carlos-admin` and `@hub-ops` (and each spoke's old bot username) and wakes `main`.
- `ignoreUsernames` lists the username the bot is posting as, so a reply cannot wake another turn. After the username change, that list follows the new username. The old string stays a route target, not an ignored author, once nothing posts as that user.
- `HUB_CHIEF_ALIASES` gains `hub-ops` and `hub ops` and keeps every `carlos*` key until Casey closes the window. Spoke sweeps gain the same kind of map for `antonio-admin` where a board still mentions it.

**Keycloak.** No new user, and no rename of a user into an agent. Before the first fleet change, a human lists realm users and confirms the migration note (no `antonio-admin` / `gcp-admin`). A leftover with a person's name is disabled. It is not turned into the assistant's login. Agents stay on Control API tokens. An id change is a new token minted first (`CONTROL_API_TOKEN_<NEW>`), and the old token is revoked only after the new seat has answered.

**Continuity.** Audit events, spend logs, and old Mattermost posts keep the old id and the old username text. Reports that group by persona learn the old id as an alias. The log itself is not rewritten. Planka username `carlos` stays for this cut; the display name may become "Hub Ops". Board membership and the tenant key stay on that user.

## 5. Work breakdown

Casey accepted D1–D7 on 2026-10-23. Unit 1 is this pull request. Units 2–8, 10, and 11 are later pull requests or attended edits; unit 9 waits for Casey to close the window.

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| 1 | This plan | hub-admin assistant | none | Plan merged. No runtime diff | none: documentation | this PR |
| 2 | Alias window | fleet PR, then the chart default in axle | D1, D6 | Router matches old and new hub handles; alias map resolves both to `main`; a post as the live bot does not route; `@carlos-admin` still wakes `main` | human: Casey — mention both handles in `#hub-ops` and receive one reply each | after acceptance |
| 3 | Charter replace | agent-packs, then an attended file replace on the live workspace | D1, D7 | New SOUL/IDENTITY/AGENTS on `main` use the role sentence. The live `MEMORY.md` is not edited here (unit 10). The pack seed of MEMORY drops the personal heading so a fresh seat does not boot with it. A booted seat is updated by the replace, not by boot | human: Casey — ask the hub front door who it is; the reply names Hub Ops and does not name a person | hub first |
| 4 | Mattermost username, same user id | human in Mattermost, fleet account `name` | 2, 3 | User id unchanged. Username `hub-ops`. Display name "Hub Ops". History still under that user. Old `@carlos-admin` text still routes | human: Casey — old and new mentions | hub |
| 5 | Planka display name | hub-boards values, display name only | D5 | Username `carlos` and the tenant key unchanged. Display name "Hub Ops". A card mention of `@carlos` still wakes `main` | none: hub board. Confirm `planka_status` for `main` still authenticates | hub |
| 6 | First-name id carry, one seat | agent-packs + fleet token + carry runbook | D2 | New id on the roster, token minted first, crons point at the new id, old workspace and store still on disk, old id aliased. Seat answers a `sessions_send` with the role name | none on the hub. On a spoke, the same unit uses the canary spoke before a customer spoke | one seat |
| 7 | Spoke handles | per-tenant pack + `personaBots` | 2–4 on the hub | `<slug>-assistant` is the bot username. Antonio strings route for the window. EC and CI `main` titles stay role titles; CI `sss` follows D4 | spoke: canary, then Tenant D, then Tenant C. Message: "who are you?". Reply: the tenant assistant, no person name | per spoke |
| 8 | Operator docs and wiki style | axle docs, axle-docs | 3 | Skills and the six runbooks name the handle. Wiki style guide stops blessing first names. Status notes untouched. Repo copies only; the Mac Studio assistant is unit 11 | none: docs | after 3 |
| 9 | Close the window | Casey | D6 | Old routes and `carlos*` aliases removed. Old tokens revoked by disabling the secret version. Deactivated specialist bots deleted only in this unit | human: Casey — one mention of the old handle does not wake a turn | last |
| 10 | Live memory self-references | attended, on the gateway workspace | 3 | Backup taken first. Scan of live `MEMORY.md` and `memory/` files finds no line where the seat names itself as a person. Lines about humans are unchanged. `archive-personas` was not run | human: Casey — on the hub front door, a memory line that said "I am Carlos" now says the role, and a note about Casey is still there | hub first, then the spoke order in D3 |
| 11 | Hub-admin assistant on the Mac Studio | Casey, attended | 4, 8 | Grok Bot and Claude Code on the Mac Studio name the front door Hub Ops / `@hub-ops`. Their own memory and any local routine no longer say Carlos or `@carlos-admin`. Notes about humans stay. Repo skills remain the `docs_read` source (unit 8) | human: Casey — ask each assistant who the hub front door is | after the handle cutover |

### Live memory (unit 10)

On each booted seat. Hub first, then the spoke order in D3. The pack seed is not this step. Compose-config does not overwrite a file that has already booted, so a pack edit leaves the live notes as they are.

1. Copy `MEMORY.md` and the files under `memory/` to a backup beside the workspace. Do not run `archive-personas`. Do not move `workspace/<id>`.
2. Scan those live files for a self-reference: a line where the seat names itself as a person. Examples: "I am Carlos", "my name is Sonya", a signature the seat uses for itself (`— Elena — Engineering`).
3. Attended. Edit only those lines, to the role sentence. A line about a human stays, including when a personal name appears in it (Casey, firm staff, a customer, a family member).
4. Leave the backup on disk until the identity check has been seen.

### Mac Studio assistant (unit 11)

After unit 4 the handle is `hub-ops`. After unit 8, `docs_read` of `docs/skills/hub-admin/` names that handle. Grok Bot and Claude Code on the Mac Studio are the hub-admin assistant. They load the repo skills through Axle MCP, and they also keep memory and local routines on that machine (`docs/skills/hub-admin/openclaw-version-monitor/SKILL.md` names a Grok Bot routine and a Claude Code cron). `docs_read` does not overwrite either.

Attended, on the Mac Studio: scan that memory and any local skill or routine for Carlos, `@carlos-admin`, and the same self-reference rule as unit 10. Edit only those lines. Notes about humans stay. Ask each assistant who the hub front door is. The answer is Hub Ops, handle `@hub-ops`.

## 6. Verification and acceptance

This pull request: the diff is `docs/plan/remove-agent-personhood-plan.md` only.

After acceptance, each unit's "Definition of done" is the check. The identity check, on the hub and on a spoke, is one question ("who are you?") and a reply that states the role, uses no person name, and uses no gendered pronoun for itself. A second check posts the old handle and the new handle and gets one wake each, until unit 9. Unit 10's check is the scan plus the backup, with a human note left untouched. Unit 11's check is the two Mac Studio assistants.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | USD 0 for this pull request | Document only | n/a |
| Run cost | USD 0 / month from the decision | No new service. A later charter replace is one short turn per seat | n/a |
| Cost avoided or removed | none claimed | Person names are not a spend line | |

A later implementation card estimates its own runner spend. This draft does not.

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| People keep typing `@carlos-admin` | High / lost requests if the route is removed early | Unit 2 lands before the username change. Unit 9 waits for Casey |
| Pack merge mistaken for a live prompt change | High / seat still speaks as Carlos | Unit 3 is an attended replace. Boot logs that say `keep` are the expected line, not success |
| Planka mint on user `carlos` | Low if D5 holds / hub tenant key replaced | Display name only. `keepKeys: [main]` stays. No second Planka user for `main` |
| Agent-id carry drops sessions | Certain for the new id / old transcripts stay on the old id, which is the runbook's outcome | One seat. Old store not deleted. Rollback puts the old id back on the roster |
| Token revoked before the new seat answers | Low / that seat cannot call the Control API | Mint first. Revoke in unit 9 by disabling the version |
| Two replies during the window (gateway on the new username, router on the old) | Medium / duplicate answers | Router rule for the old string; gateway `requireMention` only sees the current username. Ignore the username that actually posts |
| `archive-personas` used to "reset" `main` | Low / live memory moved aside | Forbidden for this work. Unit 3 does not edit live `MEMORY.md`. Unit 10 copies the files aside first, then edits self-reference lines only |
| A memory edit rewrites a note about a human | Medium / a person's note is lost or the seat still says "I am Carlos" | Unit 10 is attended. The backup stays until the identity check. Only a self-reference line is edited |

**Rollback that is safe:** revert the fleet values (router rules, alias keys, account display name). Rename the Mattermost user back to `carlos-admin` while the user id is the same one. Restore charter files from the copy taken before the replace.

**These steps cannot be undone:**

- Destroying a Secret Manager version of a persona token. Disabling a version can be reversed; destroying it cannot.
- Minting a new Planka API key for user `carlos`. That replaces the hub tenant key.
- Deleting the Mattermost user, the Planka user, or an OpenClaw agent store. Post history and sessions go with the user or the store.
- Running `archive-personas` against `main`, or any move of `workspace/main`. The seat's notes leave the live tree.
- Rewriting audit events or LiteLLM spend rows so old ids look like new ids. The series would no longer match the record.

**Order.** Aliases, then charter text, then the live memory scan on that seat (unit 10), then the Mattermost username, then Planka display name, then id carries one seat at a time (each carry includes that seat's memory scan), then spokes (canary, then Tenant D and Tenant C, then the Antonio spokes and the department bench), then the Mac Studio assistant (unit 11, after the hub handle and the repo skills), then close the window. Keycloak has no step unless the realm listing finds a leftover user, and that step is "disable", done by a human.

### Decisions

Casey accepted every recommendation below on 2026-10-23 ("take the recs"). The recommendation text is unchanged.

| ID | Decision | Recommendation | Accepted |
|---|---|---|---|
| D1 | Front-door agent id | Keep `main`. Chat handle `hub-ops` on the hub and `<slug>-assistant` on a spoke | Casey, 2026-10-23 |
| D2 | First-name agent ids (`sonya-support` and the department bench) | Carry them to the function ids in section 4, one seat at a time, after the hub handle cut. Alternative: change display names and prompts only, and leave the ids | Casey, 2026-10-23 |
| D3 | Order of spokes | Hub first. Then the canary spoke. Then Tenant D and Tenant C. Then every other spoke, including Tenant E, under the same rule | Casey, 2026-10-23 |
| D4 | Tenant C `sss` | Keep id `sss`. Display name "SSS assistant". Drop "Maria" and "her" | Casey, 2026-10-23 |
| D5 | Planka user `carlos` | Keep the username and the key. Change the display name to "Hub Ops" when the Mattermost display name changes | Casey, 2026-10-23 |
| D6 | How long old mentions work | Until Casey closes the window in unit 9. No date in this plan | Casey, 2026-10-23 |
| D7 | Voice | Role sentence, no biography, no gendered pronoun for the assistant. One tone line ("direct and short") may stay. Human names stay in `USER.md` | Casey, 2026-10-23 |

## 9. Sources

- `docs/adr/ADR-001-planes-and-identities.md` — agents are not admin identities.
- `docs/adr/ADR-009-gateway-agent-shape.md` — one fronted seat, id `main`.
- `docs/adr/ADR-011-mattermost-mention-router.md` — mention rules and ignore list.
- `docs/runbooks/hub-agents.md` — token model and the persona-id carry.
- `docs/runbooks/hub-agent-identity.md` — hub-agent label; `admin` refused as a display name.
- `docs/skills/hub-admin/README.md` — Carlos in the trust model; `@carlos-admin`.
- `services/control-api/src/persona-alias.js` — `carlos*` → `main`.
- `charts/axle-hub/values.yaml` — the same alias map and the router examples.
- `your-org-fleet:hub/values.yaml` (`4ff0827e`) — live router.
- `your-org-fleet:hub/agents-values.yaml` (`f76a21b1`) — live account name and tokens.
- `your-org-fleet:bootstrap/values/hub-boards.yaml` (`11e1dc3c`) — Planka user `carlos` and `keepKeys`.
- `agent-packs:hub/defaults/personas/main/SOUL.md` and `IDENTITY.md` (`07975f88`) — "You are Carlos", `Firstname — Title`.
- `agent-packs:tenants/tenant-d/pack.yaml`, `tenants/tenant-c/pack.yaml` — role titles already in use, and Maria on `sss`.
- `your-org/axle-docs:wiki/README.md` — style guide allows the persona names.
- Casey, Hub Mattermost #models, 2026-10-23 — remove personhood; reconsider names such as Carlos and Antonio.
- Casey, 2026-10-23 — "take the recs": D1–D7 accepted as written.
- Casey, Hub Mattermost, 2026-10-23 — whether removing the names affects memory, skills, or tools. Section 2.2, unit 10, and unit 11 are the answer promised before merge.
- `agent-packs` at `07975f88` — skill files, the nine hub cron `message` bodies, `axle.spoke.wiki-upkeep`, and the relay lines in IDENTITY.md.
- Axle `9e7af71d` — MCP tool descriptions in `services/mcp-axle/src/edge.js` and `services/mcp/**`; mention-router values and tests; `REVIEWER_DISPLAY`.

## Implementation status

- 2026-10-23 — plan drafted (P0). No runtime change.
- 2026-10-23 — Casey accepted D1–D7 as written ("take the recs"). This pull request records that acceptance. It does not merge from here, and it still contains no runtime diff.
- 2026-10-23 — section 2.2 inventories skills, cron prompts, Axle MCP tool descriptions, control-api and mention-router rules, and relay signatures. Unit 10 is the attended live-memory edit. Unit 11 is Grok Bot and Claude Code on the Mac Studio, after the handle cutover. Still a document only.
