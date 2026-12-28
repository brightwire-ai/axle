---
name: work-topology
description: "The four work topologies of the spoke project workflow (single, owner+reviewer, owner+contributors+merge, pipeline): how to choose one at plan time, stamp it on the EPIC, tile the cards to match and check the tiling at review; plus the pure-python helpers (route_topology, reduce_findings, merge_jsonl, scorecard, card_trace) for joins and closeout metrics. Use when writing or reviewing an implementation plan, cutting cards from it, or joining contributor results. Do NOT use for the board mechanics (board-conventions), the plan procedure (implementation-plan) or memory routing (memory-topology)."
metadata:
  owner: axle-platform
  version: 2.0.0
  verification: skills/work-topology/scripts/test_work_topology_tools.py
  origin: "seed shared; rewritten to the PRD v0.2 5.7 catalogue (plan C04); the T0-T8 catalogue and its recipe names survive only as script ids"
---

# work-topology

Topology is the **shape** of the work: who owns which card, which cards run in parallel, where the
results join and where a reviewer or a human sits. It is chosen once, in the implementation plan
(skill `implementation-plan`), written into the EPIC's `card-state.v1` block as `topology`, and the
plan reviewer (`critical-review`, plan mode) checks that the cards tile it. Lists, labels, briefs and
comment shapes are `board-conventions`; this skill never restates them.

**Freeze line:** the harness runs the model, the card loop proves the work, the topology chooses the
shape, the board is the bus. Fix the layer that owns a failure.

## 1. The catalogue

| Topology | Shape | Use when | Cards |
|---|---|---|---|
| `single` | The owner executes and self-checks; no separate reviewer | R0, one unit of work, reversible, cheap to verify | One work card; `## REPORT qa` with the evidence the owner opened |
| `owner+reviewer` | The owner executes; a **different** persona reviews each card | Default for R1 and anything customer-facing | Work cards plus a `## REVIEW` per card by the reviewer named on the EPIC |
| `owner+contributors+merge` | The owner dispatches parallel contributor cards with disjoint `## OWNS`; a **merge card** owned by the owner joins the results and is reviewed | Research packs, multi-section documents, page sets, multi-file audits | 2 to 5 contributor cards in flight, one merge card whose `## INPUTS` lists every contributor report |
| `pipeline` | Cards with real input dependencies; one active card at a time | Draft, design, QA, publish chains; anything where B consumes A's artefact | Each card's `## INPUTS` names the predecessor's `## REPORT`; `depends_on` set in the state block |

Composites are allowed when the plan says so in one line (a `pipeline` whose middle stage is
`owner+contributors+merge`); the EPIC carries the outer shape. Fan-out stays at or under **5
concurrent cards per board**. Reviewers never edit; implementers never review their own card.

## 2. Choosing (plan time)

Answer in order; the first solid match wins.

1. One unit, reversible, R0, the owner can verify it alone? `single`.
2. Each step consumes the previous artefact and nothing can run alongside? `pipeline`.
3. Several independent angles, sections, files or sources that must become one result? `owner+contributors+merge`.
4. Otherwise, and always for R1, R2 or a customer-facing deliverable: `owner+reviewer`.

Then name the **critical path** (the longest unavoidable chain of cards) in the plan and optimise
that, not the card count. Human edges go only where the PRD's decision rules put them (customer-facing
publish or send, over-estimate, a blocker only a human can clear); a preview is not a gate.

## 3. Tiling rules (what the reviewer checks)

- Every card has exactly one owner and an `## OWNS` set that intersects no other card's.
- `owner+contributors+merge`: contributor `## OWNS` are disjoint and together cover the deliverable;
  the merge card owns the joined artefact only; the merge card is the one that gets the `## REVIEW`.
- `pipeline`: every edge is real. Test: name in one sentence what the predecessor must produce and
  the successor consumes; if you cannot, the dependency is fake — delete the edge or merge the cards.
- `owner+reviewer`: the reviewer named on the EPIC is a different persona (or an isolated session on
  a different model family) from the implementer of every card.
- Width: never more than 5 cards in `In Progress` on one board; a plan that needs more is two projects.
- A stalled contributor (peer SLA in `card-execute`) does not stop the join: the merge card records
  the missing part ("2 of 3 contributors reported") instead of hiding it.

## 4. Coding versus domain work

The same four shapes. Only the bindings change: a coding card is `lane:coder` and its implementer is
a runner (`coder-dispatch`), its evidence is tests and CI, its artefact is a pull request; a domain
card is `lane:persona`, its evidence is an openable document, page, record or dashboard and a
checklist, its artefact lives in the spoke's document system or content repo.

## 5. Helpers (scripts/, pure python, tests in `test_work_topology_tools.py`)

The scripts keep the legacy `T0`-`T8` ids as their vocabulary; map the catalogue onto them when you
call one: `single` = `T0_single`, `pipeline` = `T1_pipeline`, `owner+contributors+merge` =
`T2_fork_join` (or `T3_map_reduce_verify` when the join needs a deterministic reducer),
`owner+reviewer` = `T7_implement_verify`.

| Script | Purpose |
|---|---|
| `route_topology.py --topology <id> --cards a,b,c` | Default lanes (budget for contributors, premium for merge and review) and dispatch order for a card set |
| `merge_jsonl.py` | Join contributor JSONL outputs into one array for the merge card |
| `reduce_findings.py` | Deterministic reducer for a merge card: dedupe, schema-check, sort, drop malformed; never an LLM |
| `scorecard.py` | Validate and aggregate the closeout `## TOPOLOGY_SCORECARD` (verifier kills, kickbacks, interventions) for the retro card |
| `card_trace.py` | Append and validate per-card execution traces (JSONL) when a project keeps them |

Run the tests with `python3 -m pytest scripts/test_work_topology_tools.py -q` from this directory.

## 6. Closeout

`project-close` pastes the scorecard on the EPIC before archiving; the metrics feed the `projects`
dataset and the monthly process review (PRD 5.9). Fill it from evidence on the board, never from memory.

```markdown
## TOPOLOGY_SCORECARD
- topology: single | owner+reviewer | owner+contributors+merge | pipeline
- width_peak: <max cards in In Progress at once>
- critical_path_note: <planned chain versus what actually gated>
- verifier_kills: <REVIEW changes count>
- kickbacks: <cards returned from QA>
- human_interventions: <count and why>
- missing_contributors_visible: yes | no (e.g. 2/3)
- residuals: <forked cards left open>
```

## Anti-patterns

- A numbered list mistaken for a pipeline (fake edges).
- Chat as the state between cards; the board is the bus.
- Many contributors feeding one giant synthesis prompt without a reducer.
- A reviewer without the authority to return the card.
- Silent incompleteness when a contributor stalls.
- Reviewing your own card; a human "please continue" mid-loop.
- Cutting a board for work that is `single` and needs no board.
