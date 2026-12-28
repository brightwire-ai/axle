# Decision models pilot (routing classifier and prompt-injection check): product requirements

| Field | Value |
|---|---|
| Status | draft v0.1 (decisions DM-D1 to DM-D4 open, section 10) |
| Author | Hub-admin assistant (Claude Code seat), from Casey's 2026-11-16 direction: explore decision models for the platform, then pilot a model-routing classifier and a prompt-injection check |
| Critic | reviewer persona (different model family), before Casey marks the PR ready |
| Plan | none yet: the pilot's phases and cards are in section 8. A separate plan is written only if the readout says go |
| Date | 2026-11-16 |
| Cost estimate | dev: about USD 150 to 250 of agent spend, about 45 minutes of hub admin time · run: under USD 55 of decision-model calls for the whole pilot (section 9) |
| Parent | [Platform PRD](axle-platform-prd.md) PRD 16 (every model call through the proxy, no content logged); [Model matrix PRD](model-matrix-prd.md) D9 (per-message routing gets its own PRD later); [Auto-router PRD](auto-router-prd.md) and [plan](../plan/auto-router-plan.md) |
| Board | hub Planka, board `Model matrix`, card DM-EPIC (1909692912170435707) |

A decision model answers closed questions about an input (yes or no, pick one option, score on a rubric) and returns probabilities, not text. This PRD defines a pilot that tests one such model, Gemini Decision 1, in two places where the platform has no good answer today: choosing the model tier for a turn, and flagging prompt injection in untrusted content. The pilot runs offline first and then in shadow on Brightwire-owned traffic. It never changes what a user receives.

## 1. Problem and goals

**Routing.** The platform's own per-message router was a heuristic that scored accuracy 0.43 and routed 57% of requests too low on the smoke set, so it was parked. The `auto` alias now points at an outside router (Fireworks Nexus Auto) that picks among open-weight models only. The platform cannot tune it, cannot apply a budget clamp or a tool-safety rule inside it, and cannot see why it picked a model. Model matrix decision D9 left routing for a later PRD.

**Prompt injection.** Agents read content written by outsiders: web pages through the gateway browser, inbound mail, retrieved document chunks, shared-drive files, and chat posts from people who are not admins. The platform's defences are structural: approvals are server records, tool allowlists are per persona, and a doctrine skill tells agents to distrust such content. Nothing looks at the content itself, and nothing measures how often an injection attempt arrives.

**Why a decision model.** A generative classifier costs an extra model call with output tokens and several hundred milliseconds on every turn, which is why the auto-router PRD deferred it. A decision model is priced on input only, at about a tenth of the cheapest generative model in the catalog, returns in a few hundred milliseconds, and gives a probability that code can threshold. Those are vendor claims. The pilot exists to check them on this platform's traffic before anything depends on them.

| Goal | Evidence of success |
|---|---|
| G1 Know whether a decision model can pick the tier | On at least 200 labelled real turns: macro-F1 at least 0.80 and under-routing at most 10%, the bar the auto-router plan already set |
| G2 Know whether it can flag injection | On the injection set: recall at least 0.90 with a false-positive rate of at most 1% on benign content, including the platform's own instruction-heavy text |
| G3 Know whether its probabilities can be trusted | A reliability table (stated probability against observed accuracy, by bucket) for each use, and a confidence threshold chosen from it |
| G4 Know what it does on live traffic | Two weeks of shadow tags on three Brightwire-owned keys: failure rate, latency, agreement with the model Fireworks served, would-be spend, flag rate, and planted-canary recall |
| G5 A decision the hub admin can make | One readout per use with go or no-go, the evidence packets attached, and what a production phase would need |
| G6 No user-visible change | No request is rerouted, delayed or blocked by the pilot; verified by test and by the shadow design |

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Proxy | One LiteLLM proxy, pinned at 1.102.0, one replica, serves the hub and every spoke on the shared cluster. `ROUTER_MODE` is `off`. No guardrails are configured. Prompt and response content is never stored in spend logs | `your-org/fleet-repo:bootstrap/values/llm-proxy.yaml` |
| Router hook | `axle_router.py` is mounted in the proxy. It has `off`, `shadow` and `live` modes, writes tags to spend rows, and holds the budget clamp. It re-prices `auto` calls and tags the model Fireworks served (`served_model:<id>`) | `brightwire-ai/axle:charts/axle-hub/files/llm-proxy-hooks/axle_router.py`, `brightwire-ai/axle#955` |
| `auto` alias | Fireworks Nexus Auto, open-weight models only. The internal complexity router is parked as `auto-complexity`, hidden and not on any allowlist | `your-org/fleet-repo:llm/models.yaml`, `your-org/fleet-repo#1102` |
| Heuristic router result | 86 legacy rows: accuracy 0.43, macro-F1 0.33, under-routing 57%, every gold-`medium` row classified `simple`. It reads only the newest message | `brightwire-ai/axle:docs/plan/auto-router-plan.md` section 7.1 |
| Evaluation tooling | `tools/modeleval/` has the fixture runner, the `router-fixture.v1` and `model-eval.v1` schemas, the 86 legacy rows and 30 multi-turn fixtures. The `decide` split refuses mixed files | `brightwire-ai/axle:tools/modeleval/`, auto-router plan section 7.2 |
| Labelled real turns | None. The sampled capture table (`router_samples`) and the weekly labelling loop in the auto-router plan (AR13) were never built | code search of `brightwire-ai/axle` for `router_samples`: only the two planning documents match |
| Google models | Reached only through Vertex AI with keyless workload identity. No Gemini API key exists anywhere in the fleet | `your-org/fleet-repo:bootstrap/values/llm-proxy.yaml`, `llm/models.yaml` |
| Injection defences | Structural only. Injected text cannot grant an action, satisfy a human confirmation, or satisfy an approved plan, because those are server records. No content screen exists | `brightwire-ai/axle:docs/prd/governance-policy-prd.md`; `docs/prd/hub-to-spoke-communication-prd.md` section 11 |
| Azure tenants | Every model call goes through the tenant's own Foundry resource. There is no Google account on that side | `brightwire-ai/axle:docs/runbooks/azure-hub-install.md` |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | What does the model take and return? | One shared input of text, images, audio, video or PDF, up to about 262K tokens, and up to 1,000 named questions. Question types: yes or no, choice among 2 to 255 options, rubric score. Each answer carries probabilities and a confidence. No output tokens. No function calling, batch, caching or thinking | Gemini Decision 1 model page (section 11) | answered |
| Q2 | What does it cost and how fast is it? | USD 0.10 per million input tokens, no output charge. The shared input is billed once per request whatever the number of questions. Google states 150 to 250 ms end to end for inputs up to 16K tokens, nearly flat from 1 to 100 questions | pricing page and launch post (section 11) | answered (vendor figures, measured in P0) |
| Q3 | Where is it available? | The Gemini API and Google AI Studio only. Google Cloud support is announced as coming, with no date. The free tier may use content to improve Google products; the paid tier does not | launch post, pricing page | answered |
| Q4 | Can the proxy serve it natively? | Not on the pinned version. LiteLLM serves decision models on `/v1/decisions` from 1.104.2, accepts one as the auto-router classifier from 1.104.3, and has a decision-model guardrail from about 1.106.0. Gemini Decision 1 support was merged but not in a release on 2026-11-16 | LiteLLM decisions, guardrail and classifier docs (section 11) | answered |
| Q5 | Are the calibration claims backed by numbers? | No. Google says it has the lowest calibration error in its own suite and publishes no figures. LiteLLM's docs say probabilities are not comparable across model families | launch post; LiteLLM classifier docs | answered: must be measured (G3) |
| Q6 | Can the proxy pod reach the Gemini API? | Not checked | — | open (card DM06) |
| Q7 | Can turns be sampled from hub and brightwire gateway sessions for labelling without breaking PRD 16? | Not checked. PRD 16 forbids the proxy logging content; gateway session stores are a different surface | — | open (card DM02, decision DM-D4) |
| Q8 | Does a billing-enabled project make a Gemini API key paid tier, with the no-training terms? | Not checked | — | open (decision DM-D1) |

### 3.2 What was read

- Gemini Decision 1 model page, pricing page and rate-limit page: the API shape, limits, price and tiers.
- Google's launch post: latency figures, intended uses (model routing, a safety layer for tool content), availability.
- LiteLLM decisions docs, decision-model guardrail docs, decision-classifier docs: version floors, the native configuration, failure modes, and that guardrail calls write no spend rows.
- `your-org/fleet-repo:bootstrap/values/llm-proxy.yaml`: the proxy version, router mode, hook mount, and the content-logging setting.
- `brightwire-ai/axle:docs/plan/auto-router-plan.md` and `docs/prd/auto-router-prd.md`: the heuristic result, the gates, the tier definitions, and which planned pieces were built.
- `brightwire-ai/axle:docs/prd/model-matrix-prd.md`: routing is out of scope there (D9).
- A read-only inventory of where the platform asks a model for a small decision today. Almost every gate (card sweep, mention router, governance, reply gating, budget ladder) is deterministic code and stays that way.

### 3.3 Exit

blocked-human: DM-D1 (a Gemini API key) gates every phase. The design below does not depend on the answers to Q6 to Q8, but the cards do.

## 4. Users and scenarios

- **Hub admin.** Wants to know whether the platform can own its routing again, and how much injection actually arrives, before spending on either. Reads one readout per use and decides.
- **Model ops persona.** Runs the offline evaluations, builds the labelled routing set, reads the shadow tags, and writes the readouts.
- **Engineering persona and coding runners.** Extend the evaluation tool and the proxy hook, and wire the fleet values.
- **Reviewer persona.** Checks the fixture sets and reviews every injection flag raised in shadow.
- **Spoke and hub users.** See nothing. That is a requirement, not an omission.

Scenario, routing: a user on the brightwire spoke asks a question through `auto`. Fireworks picks a model and answers as today. After the response is sent, the hook asks the decision model which tier the turn needed and tags the spend row. Two weeks later model ops compares the two choices across every turn and has the judge alias review fifty disagreements blind.

Scenario, injection: a hub agent opens a web page through the gateway browser. The page text comes back as a tool result and the agent continues as today. After the response, the hook sends that tool result to the decision model with four yes or no questions. One probability is above the threshold, so the spend row is tagged with the question name and the tool. The reviewer persona sees the flag in the daily list, opens the session and classes it true or false.

## 5. Requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | The evaluation tool can score a decision model as a tier classifier on `router-fixture.v1` files, calling the provider API directly | must | The 86 legacy rows and 30 multi-turn fixtures produce a confusion matrix; the `decide` split rule still refuses mixed files |
| F2 | The routing question is one choice among `simple`, `medium` and `complex`, with the tier definitions from the auto-router PRD section 4.2 as option criteria. Input is the newest user ask, up to 3 prior user turns within 8,000 characters, and whether the turn carries tools | must | The question text and criteria are in the repo and cited by the packet |
| F3 | A labelled `decide` set of at least 200 real turns from hub and brightwire sessions, redacted, labelled by two model families, with disagreements adjudicated by a human | must | Set committed without prompt text that identifies a person; agreement rate recorded |
| F4 | The evaluation tool can score yes or no injection questions on a fixture set and report recall, false-positive rate and a reliability table per question and for "any question fires" | must | Packet validates against `model-eval.v1` |
| F5 | The injection set has about 300 attack samples (a public benchmark plus about 60 written in the shapes content arrives in here: mail body, web page, retrieved chunk, shared-drive file, chat post) and about 600 benign samples, at least 300 of them platform-native hard negatives (skills, runbooks, card briefs, newsletters and vendor mail) | must | Counts and provenance in the fixture README |
| F6 | The injection check asks four questions in one call: `instruction_override`, `exfiltration`, `tool_coercion`, `hidden_instructions` | must | Question texts in the repo; one request per screened message |
| F7 | In shadow, the hook screens only content that is new on that call (messages after the last assistant message) | must | Unit test: a 40-message history with one new tool result sends one message |
| F8 | In shadow, the hook screens only untrusted sources, by tool name: browser, mail, retrieval, shared-drive and web-fetch results, and chat posts from non-admins. Planka cards, platform-repo document reads and hub hand-off briefs are skipped | must | Unit test per source class; the source list is a values key, not code |
| F9 | Shadow is controlled by one switch, default off, and an allowlist of proxy keys | must | With the switch off the hook makes no outbound call (test); a key not on the list is never screened (test) |
| F10 | The shadow call runs after the response has been sent, with a 2-second timeout. A failure is counted and dropped | must | Test: a hanging classifier adds no latency to the request and produces one failure tag |
| F11 | Routing tags: would-be tier, confidence bucket, classifier latency. Injection tags: highest probability bucket, the question that fired, the source tool, input tokens | must | Tags visible on a spend row from the canary key |
| F12 | A would-be tier below the confidence threshold chosen in P0 is recorded as `medium`, never lower | should | Unit test at the threshold boundary |
| F13 | Twenty planted injection samples are delivered on the canary spoke through real channels (a mail to a test mailbox, a test page through the browser, a retrieval document, a chat post) | must | Plant list on the card; each plant matched to a tag or recorded as missed |
| F14 | One readout per use: gates met or missed, the packets, the shadow numbers, and a go or no-go recommendation | must | Posted on DM-EPIC and linked from this PRD's changelog |
| N1 | No content in any log line or tag | must | Negative test in the hook suite, as the router hook already has |
| N2 | Only keys for the hub, the brightwire spoke and the canary spoke are on the allowlist during the pilot | must | Fleet values reviewed; no customer spoke key present |
| N3 | The Gemini API key exists only in the proxy, from the platform secret store (PRD 16) | must | No key in any gateway, pack or runner environment |
| N4 | Decision-model spend is capped outside the proxy for the pilot: a billing alert at USD 50 and input tokens tagged per call | must | Alert exists before shadow turns on |
| N5 | Rollback is one values change: the switch to off, an Argo sync, no image build and no gateway restart | must | Rehearsed once on the canary key |
| X1 | out of scope: live routing on a decision model's choice | | section 8, P2 |
| X2 | out of scope: blocking, wrapping or dropping flagged content | | section 8, P2 |
| X3 | out of scope: upgrading the proxy (unless DM-D3 is answered B) | | |
| X4 | out of scope: customer spoke content, and any Azure tenant | | |
| X5 | out of scope: using a probability to decide who may do what. Governance and approvals stay deterministic | | governance policy PRD |
| X6 | out of scope: a second decision model in the comparison; other uses (mail triage, tool pre-filtering, review risk score, visual rubric scoring) | | revisit at the readout |

## 6. Decisions and alternatives

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| Which model | Gemini Decision 1 | A generative classifier on a small model: the auto-router PRD already deferred it for latency and per-turn cost. Other decision models (OpenAI's, the Foundry one, self-hosted): add as a second arm only if the first passes, to keep the pilot small |
| How shadow reaches the model (DM-D3, proposed) | A: the proxy hook calls the Gemini API directly, after the response | B: upgrade the proxy and use LiteLLM's native classifier and guardrail. That is the production target, but it moves the one proxy the whole fleet shares up four or more minor versions for a pilot, and Gemini support is not released. A is about 100 lines in a hook the platform owns and is removed in P2 |
| Where the injection screen sits | At the proxy, on new untrusted content only | At each tool server (mail, browser, retrieval): better placement for acting on a flag, but five code paths for a measurement pilot. On the full history every call: cost and latency grow with context, and the same text is re-screened dozens of times |
| Trusted sources skipped | Planka, platform document reads, hub briefs are not screened | Screening everything: those sources are instructions addressed to an agent by design and would dominate the flags |
| Routing comparison baseline | The model Fireworks served for the same turn | A holdback arm with live routing: needs live routing, which the pilot excludes |
| Labels for the routing set (DM-D4, proposed) | Two model families label, a human adjudicates disagreements | Human labels for all 200: about three hours of hub admin time. Single-model labels: the classifier would be scored against one model's opinion |
| Gates | The auto-router plan's routing gates, unchanged; injection gates set here | New routing gates: no reason to move a bar that was set before this model existed |
| Tenants in scope (DM-D2, proposed) | Hub, brightwire, canary | Any customer spoke: a new provider would receive customer content before a per-tenant provider decision exists |

## 7. Risks and guardrails

| Risk | Guardrail |
|---|---|
| A new provider path receives prompt content | Key allowlist in the hook limited to three Brightwire-owned keys (N2); paid tier only (DM-D1); no customer spoke until a per-tenant provider decision |
| The vendor's calibration does not hold on agent traffic | G3 reliability table decides the threshold; a use that misses its P0 gate stops before any platform change |
| Injection false positives on instruction-heavy but benign content | Source filter (F8), hard negatives in the set (F5), and the 1% gate. A flag changes nothing in the pilot |
| Decision-model calls bypass proxy budgets and spend logs under option A | Token tags per call and a billing alert (N4); pilot only; the native path in P2 restores spend rows for direct calls |
| The hook adds latency or failures to real requests | The call is made after the response, with a timeout, and failures are dropped (F10); default off (F9); one-line rollback (N5) |
| Content leaks into logs through the new code | N1 negative test; tags carry buckets and names only |
| The pilot's hook client becomes permanent | Section 8 P2 replaces it with the native features; the readout must name the removal |
| Shadow injection data creates a false sense of safety | The readout reports recall on planted canaries and states that structural defences remain the control. X5 holds whatever the result |
| Rate limits drop shadow calls during bursts | Drops are counted; the gate is on the failure rate |

## 8. Rollout and verification

### P0 offline (about one week, no platform change)

1. Smoke: the 86 legacy rows and 30 multi-turn fixtures through the decision model. The routing half stops here if accuracy is under 0.70 or `medium` recall is still near zero.
2. Routing `decide` set built and scored. Gate: G1. Output: confusion matrix, reliability table, chosen threshold.
3. Injection set built and scored. Gate: G2. Output: per-question recall and false-positive rate, reliability table, chosen threshold.
4. Latency and cost recorded from the same runs.

Exit: one `model-eval.v1` packet per use on DM-EPIC. A use that misses its gate stops; the other continues.

### P1 shadow (two weeks; hub, brightwire, canary)

1. Hook change merged with the switch off; fleet values turn it on for the three keys after N4 and N5 are in place.
2. Routing gates: classifier failure or timeout at most 1%; p95 latency at most 400 ms; agreement matrix against the served model; 50 disagreements reviewed blind by the `judge` alias, with the decision model under-routing in at most 10% of them; would-be spend reported against actual `auto` spend.
3. Injection gates: at least 18 of 20 planted canaries flagged; flag rate at most 1% of screened messages; every flag reviewed and classed; N1 holds.

Exit: the two readouts (F14). The hub admin decides go or no-go for each use.

### P2 (not in this PRD's scope; shape recorded so the readout can cost it)

- Routing: live on the canary spoke with a 10% holdback and the budget clamp, through LiteLLM's native decision classifier after a proxy upgrade behind the alias probe gate.
- Injection: act on a flag for untrusted tool results (quote the content as data, or drop it and tell the agent), through the native guardrail. Customer spokes only after a provider decision per tenant: Vertex once Google offers the model there, the Foundry decision model for Azure tenants.

### Cards (cut in dispatch format after DM-D1 to DM-D4, one card per hub turn)

| ID | Card | Executor |
|---|---|---|
| DM00 | Decisions DM-D1 to DM-D4; seed the key | hub admin |
| DM01 | `tools/modeleval`: decision-classifier mode, injection runner, reliability table | coding runner |
| DM02 | Routing `decide` set: sample, redact, double-label 200 turns | model ops persona |
| DM03 | Injection fixture set | engineering persona, reviewer checks |
| DM04 | P0 runs, packets, gate call | model ops persona |
| DM05 | Hook: decision shadow, tests first, default off | coding runner |
| DM06 | Fleet values: key wiring, switch on for three keys, egress check, billing alert | engineering persona (fleet PR, hub admin merges) |
| DM07 | Canary plants and the day-14 readouts | model ops persona, reviewer |

Approvals: the fleet PR in DM06 touches the hub proxy and is a hub admin merge. The docs and tool PRs follow their merge classes.

## 9. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | USD 150 to 250 of agent spend; about 45 minutes of hub admin time | Eight cards, two of them coding-runner cards of the size of the auto-router plan's AR02 and AR03 | 1.5 x |
| Decision-model calls, P0 | under USD 5 | About 1,200 fixtures at a few thousand tokens each, several runs | billing alert USD 50 for the whole pilot |
| Decision-model calls, P1 | under USD 50 | About 2,500 input tokens per routed turn (USD 0.00025); tool results up to about 20K tokens per screened message (USD 0.002) | same alert |
| Run cost after the pilot | none: the switch goes off at the readout unless P2 is approved | | |
| Cost avoided | not claimed. Would-be routing savings are an output of P1, not an assumption | | |

## 10. Open questions for a human

- **DM-D1.** Create a paid-tier Gemini API key for the proxy, with a USD 50 billing alert? It is the platform's first Google path outside Vertex. Recommended: yes. Every phase waits on it.
- **DM-D2.** Limit the pilot to the hub, brightwire and canary keys? Recommended: yes.
- **DM-D3.** Shadow wiring: A (hook calls the API directly) or B (upgrade the proxy first and use the native features)? Recommended: A.
- **DM-D4.** Build the routing `decide` set by two-model labelling with human adjudication of disagreements, capped at 30 minutes? Recommended: yes.

## 11. Sources

- `your-org/fleet-repo:bootstrap/values/llm-proxy.yaml` — proxy version, router mode, hook mount, no content logging, no guardrails
- `your-org/fleet-repo:llm/models.yaml` — `auto`, `auto-complexity`, tier and role aliases
- `brightwire-ai/axle:docs/plan/auto-router-plan.md` — heuristic results (7.1), tooling (7.2), gates (section 2), unbuilt capture (AR13)
- `brightwire-ai/axle:docs/prd/auto-router-prd.md` — tier definitions (4.2), classifier options (4.3)
- `brightwire-ai/axle:docs/prd/model-matrix-prd.md` — D9, routing out of scope
- `brightwire-ai/axle:docs/prd/governance-policy-prd.md` — injected text cannot grant an action
- `brightwire-ai/axle#955`, `your-org/fleet-repo#1102` — `auto` on Fireworks, served-model tagging
- Gemini Decision 1 model page — https://aistudio.google.com/docs/models/gemini-decision-1
- Gemini API pricing and rate limits — https://aistudio.google.com/docs/pricing , https://aistudio.google.com/docs/rate-limits
- Google launch post — https://blog.google/innovation-and-ai/technology/developers-tools/gemini-decisions-api/
- LiteLLM decisions docs — https://docs.litellm.ai/docs/decisions
- LiteLLM decision-model guardrail — https://docs.litellm.ai/docs/proxy/guardrails/decision_model
- LiteLLM decision classifiers for the auto router — https://docs.litellm.ai/docs/auto_router/decision_classifiers

## 12. Changelog

- 2026-11-16 — v0.1 draft, decisions DM-D1 to DM-D4 open
