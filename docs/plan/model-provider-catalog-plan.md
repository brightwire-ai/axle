# Model provider catalog: implementation plan

| Field | Value |
|---|---|
| Status | draft (P0 research) |
| Author | hub-agent:main |
| Reviewer(s) | reviewer (routine docs/**); Casey marks the pull request ready |
| PRD | none: this is the Fireworks-first slice of the accepted discovery read in `docs/prd/model-matrix-prd.md` section 4.4. It does not replace that PRD. |
| Date | 2026-11-11 |
| Cost estimate | dev: USD 35 LLM, cap USD 53, plus about 1 human hour · run: USD 1/month, cap USD 2 (section 7) |

## 1. Summary

Casey asked on 2026-11-11 for a Hub Pulse view of the models a provider actually serves, starting with Fireworks, kept current on a weekly or evening cadence, so a new model can be considered for the proxy or for a tier. The accepted model-matrix PRD already requires that read. It is not built. This plan builds the Fireworks slice only: a read-only Control API list that uses the key the proxy already holds, a new Hub Pulse page that is not the existing Model sign-ins page, and a weekly diff that posts when something changed and opens one consider card. It does not add a chat skill, it does not add an MCP server, and it does not change a pin.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Discovery | Specified, not shipped. A weekly read lists provider models with the proxy's keys (Fireworks `GET /v1/models` among them), diffs a snapshot and fleet `llm/models.yaml`, and opens a card only on a trigger. The file `services/control-api/src/modeldiscovery.js` is not on main. `docs/plan/` has no `model-evaluation-plan.md`, which is the document that was supposed to expand this card. | `brightwire-ai/axle:docs/prd/model-matrix-prd.md` §4.4 and §3 Discovery row; `brightwire-ai/axle:docs/plan/model-matrix-plan.md` card MM20a; directory listing of `services/control-api/src` and `docs/plan` on 2026-11-11 |
| What agents can list today | `GET /api/llm-proxy/models` returns the catalog the proxy serves (name, provider, upstream, costs, limits, allowlist). It does not call a provider's model list. On 2026-11-11 that catalog's Fireworks rows were text aliases only (`glm-5p3`, `glm-5p3-flash`, `glm-5p2`, `deepseek-v4-pro`, `deepseek-v4-flash`, `kimi-k3`, `kimi-k2p6`, `gpt-oss-120b`). The image alias was `openai/gpt-image-2`. No Fireworks image id was in the catalog. | `brightwire-ai/axle:docs/plan/llm-proxy-management-plan.md`; observation of `GET /api/llm-proxy/models` on 2026-11-11; `your-org/fleet-repo:llm/models.yaml` (`default` upstream `fireworks_ai/.../glm-5p3`) |
| Pins move by pull request | A pin moves only by a fleet pull request that cites an evaluation packet or a decision id. Discovery is read-only. | `brightwire-ai/axle:docs/prd/model-matrix-prd.md` §4.2 rule 4 and §2 |
| Hub Pulse data path | Hub Pulse reads the Control API. It holds no provider credential. Pages are hub-gated. | `brightwire-ai/axle:docs/runbooks/hub-pulse.md` (Data and HP02) |
| Existing Models pages | `/models` is subscription sign-in health, not a provider catalog. `/model-usage` is spend and subscription quota. | `brightwire-ai/axle:services/pulse/app/models/page.tsx`; `brightwire-ai/axle:services/pulse/app/model-usage/page.tsx` |
| No Fireworks skill or MCP server | `services/mcp/` has no Fireworks server. A chat skill cannot call the provider list without a key, and public pages are not the catalog. | directory listing of `brightwire-ai/axle:services/mcp` on 2026-11-11 |
| In flight | Draft `brightwire-ai/axle#1370` extends the alias probe. It is not the discovery read. | `brightwire-ai/axle#1370` |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Skill, MCP server, or the accepted discovery read? | Casey offered either a skill or an MCP server. | Neither. The accepted design is a Control API read using the proxy's key, then a Hub Pulse page. A skill has no provider key. A new MCP server would be a second secret path, and Pulse is not allowed to hold a provider credential. | answered |
| Q2 | Weekly or every evening? | The cadence is the only schedule choice Casey left open. | Assume weekly, Monday 14:00 UTC, which is already the accepted cron in MM20a. An evening run adds cost and noise without a stated need. | answered, assumption; open for Casey to override |
| Q3 | Does a new model get added to the proxy automatically? | A wrong pin changes every seat on that alias. | No. The page shows it. A non-empty diff can open one consider card. A pin is a later fleet pull request, out of this plan. | answered |
| Q4 | Where does the page live? | `/models` is already sign-ins. | New hub path `/model-providers`. Do not replace `/models` or `/model-usage`. | answered |
| Q5 | Are image models in the first slice? | The request named new Fireworks image models. | Yes, as rows with a modality. They do not enter the chat bake-off in §4.7. A consider card may name them. No image pin in this plan. | answered, assumption |

### 3.2 What was read

- `brightwire-ai/axle:docs/templates/plan-template.md` — headings kept below.
- `brightwire-ai/axle:docs/prd/model-matrix-prd.md` — discovery is the only evaluation trigger; pins move by pull request; Fireworks stays the open-weight provider; run cost about USD 2/month for the full weekly read.
- `brightwire-ai/axle:docs/plan/model-matrix-plan.md` — MM20a is the unbuilt discovery card; MM11 is a spend tile, not a provider list; MM20's evaluation plan is a separate document.
- `brightwire-ai/axle:docs/plan/llm-proxy-management-plan.md` — `GET /api/llm-proxy/models` is the proxy catalog.
- `brightwire-ai/axle:docs/runbooks/hub-pulse.md` — Pulse calls the Control API only.
- `brightwire-ai/axle:services/pulse/app/models/page.tsx` — sign-ins page.
- `brightwire-ai/axle:services/pulse/app/model-usage/page.tsx` — spend and quota page.
- `brightwire-ai/axle:services/control-api/src` directory — no `modeldiscovery.js`.
- `brightwire-ai/axle:services/mcp` directory — no Fireworks server.
- `brightwire-ai/axle:docs/plan` directory — no `model-evaluation-plan.md`.
- `your-org/fleet-repo:llm/models.yaml` — `default` is a Fireworks `glm-5p3` upstream.
- `brightwire-ai/axle#1370` — open draft probe, not discovery.
- `GET /api/llm-proxy/models` on 2026-11-11 — catalog observation in section 2. Not a provider list.

### 3.3 Findings that change the plan

- Section 4 does not add a skill or an MCP server. It implements MM20a for one provider and a page.
- Section 4 uses a new path because `/models` is taken.
- Section 5 stops at list, page, and consider card. Bake-offs and pin pull requests stay on the model-matrix board.
- Section 7 uses the PRD's USD 2/month figure as the basis and prices this slice lower because it is one provider.

### 3.4 Exit

plan_ok. The only human override is the cadence (Q2). The image-card assumption (Q5) is reversible without a redesign.

## 4. Target design

One read, one page, one weekly diff. Fireworks first. The shape allows a later provider without a second page.

The read:

- New route `GET /api/llm-proxy/discovery?provider=fireworks`. Read-only. Same scope family as `GET /api/llm-proxy/models`.
- Calls Fireworks `GET /v1/models` with the key the proxy already holds. The key is not in the response, the audit, or the page.
- Stores one snapshot row: time, provider, model id, modality when the payload has it, and a hash of the id set.
- Diffs the snapshot against the previous snapshot and against fleet `llm/models.yaml`.
- Each row is `inCatalog` true or false. A row absent from the catalog is not callable.
- Recorded fixtures in unit tests. Tests do not call the network.
- `provider` other than `fireworks` answers 400 until a later unit.

The page:

- Hub Pulse path `/model-providers`, hub profile only, viewer may read.
- Table: provider, model id, modality, in catalog, new since previous snapshot, removed since previous snapshot.
- Empty and error states say the read failed. They do not invent rows.
- No button that edits the catalog, the allowlist, or a tier alias.

The week:

- Monday 14:00 UTC. A model-ops cron calls the route and posts to `#models` only when the diff is non-empty.
- At most one consider card per week on the Model matrix board. The card names new and removed ids and says nothing was enabled.
- A chat bake-off is not started. Image rows are listed and may be named on that card. They do not change the image alias or any tier.

Out of this plan: other providers; the spend tile; bake-offs; any fleet catalog edit.

## 5. Work breakdown

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| 1 | Fireworks discovery read: route, snapshot, catalog diff, fixtures | engineering | none | Fixture tests show a new id as not in catalog and a known id as in catalog. No key-shaped string in the response. Other providers are 400. | none: hub Control API only | USD 15 |
| 2 | Hub Pulse page `/model-providers` | engineering | 1 | Fixture rows for in-catalog, new, and removed. A failed read invents nothing. Spoke profile does not mount it. | human: Casey opens the hub page | USD 12 |
| 3 | Weekly Monday 14:00 UTC job | miguel-model-ops and engineering | 1 | Empty diff posts nothing. A fixture diff posts one digest and one card. Same week does not open a second card. | human: Casey, hub channel post | USD 8 |

## 6. Verification and acceptance

- Reviewer checks this plan against the sources in section 9.
- After unit 1, fixture tests are the proof.
- After unit 2, Casey opens the hub page.
- After unit 3, an empty week is silent, and the proxy catalog is unchanged.
- No pull request in this plan edits fleet catalog, policy, or hub values.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | USD 35 LLM; about 1 human hour | Three cards in section 5. Recent control-api runners landed around USD 2 to 9; unit 1 is larger because of fixtures. | USD 53 LLM |
| Run cost | USD 1/month | Accepted PRD prices the full five-provider weekly read at about USD 2/month. This slice is one list call a week. | USD 2/month |
| Cost avoided | none claimed | A consider card is not a cheaper alias | n/a |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| The list call uses the production provider key | Low / high if the key leaks | Read-only list. Key stays in the proxy. Redaction test in unit 1. Disable the route. |
| A new id is mistaken for callable | Medium / medium | Page and card say not in catalog. Unit 3 does not edit the catalog. |
| Weekly noise | Low | Empty diff is silent. One card per week. Disable the cron. |
| Page collides with Model sign-ins | Low | New path only. |
| A second discovery design | Medium | This is MM20a for one provider. Later providers extend the same route. |

Open questions for a human:

- Keep Monday 14:00 UTC, or switch to every evening? Default is Monday.
- Should a new image model open the consider card, or only sit on the page? Default: it may be named on the weekly card, and it does not change a pin.

## 9. Sources

- `brightwire-ai/axle:docs/templates/plan-template.md`
- `brightwire-ai/axle:docs/prd/model-matrix-prd.md`
- `brightwire-ai/axle:docs/plan/model-matrix-plan.md`
- `brightwire-ai/axle:docs/plan/llm-proxy-management-plan.md`
- `brightwire-ai/axle:docs/runbooks/hub-pulse.md`
- `brightwire-ai/axle:services/pulse/app/models/page.tsx`
- `brightwire-ai/axle:services/pulse/app/model-usage/page.tsx`
- `brightwire-ai/axle:services/control-api/src` (no modeldiscovery.js)
- `brightwire-ai/axle:services/mcp` (no Fireworks server)
- `brightwire-ai/axle:docs/plan` (no model-evaluation-plan.md)
- `your-org/fleet-repo:llm/models.yaml`
- `brightwire-ai/axle#1370`
- Observation 2026-11-11 `GET /api/llm-proxy/models`

## Implementation status

- 2026-11-11 — plan drafted (P0 research phase).
