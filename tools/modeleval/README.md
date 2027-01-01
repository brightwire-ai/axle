# tools/modeleval

The Axle model evaluation harness (plan: `docs/plan/model-eval-plan.md`; chat-tier process:
`docs/prd/auto-router-prd.md` Section 6). This directory is the foundation delivered by cards ME01 and
ME04. The bake-off runners (`orchestration.py`, `coding.py`), the task builders and the scoreboard land
in later cards and build on what is here.

## What is here

| Module | Purpose |
|---|---|
| `modeleval/schemas.py` | Loads `schemas/model-eval.v1.json`, `orch-task.v1.json`, `code-task.v1.json` (repository root) and validates documents. |
| `modeleval/packet.py` | `model-eval.v1` rules JSON Schema cannot state: no prompt text anywhere, zero spend means disqualified (never a 0.00 USD winner), `rank_policy` is `value_above_floor`, a failed floor cannot win, equal-N per role, a `pr` recommendation needs a `decide` split and a `replace_*` verdict. |
| `modeleval/tasks.py` | Task-set loading and the contamination rule as code: `select_split(rows, "decide")` refuses smoke, tune, gate and legacy rows outright. `task_set_id` is content-addressed. |
| `modeleval/redact.py` | Removes e-mail addresses, tenant hostnames and namespaces, project ids, keys, tokens and chat channel ids from task inputs; `residual_problems` proves it. |
| `modeleval/legacy_import.py` | Converts the legacy Pulse banks (archive branch `archive/modeleval-2026-09`) into `orch-task.v1` rows: 59 plan/review rows as `split: smoke` (12 of them `author_class: frontier_proxy`, not human), 10 L3 context-trap items as `mode: tools`, `split: gate`. |
| `modeleval/seal.py` | Sealed worktree for coding tasks: the pre-solution tree in a fresh repo with one orphan commit, solution commit unreachable and absent. |
| `modeleval/grade.py` | Applies hidden tests from the solution tree and runs the task's test command (pytest, `node --test`, vitest, chart shell suites, custom) in a credential-scrubbed environment. |
| `modeleval/corpus.py` | Reject filters that turn merged PRs into candidate coding tasks (tests present, at most 400 non-test lines, one component, not docs-only, not automation-authored) with a yield summary. |
| `modeleval/lanegate.py` | The legacy lane gate (premium +5 points on l2/l3 or fail-cost at most 0.8x) with equal-N, same task set and same seeds enforced; budget = cheapest above the l1 floor, premium = best passes per USD above the hard-tier floor. |
| `fixtures/legacy/**` | The imported legacy rows. Smoke and gate only; they never decide an alias. |
| `modeleval/router_fixtures.py` | Bucket 1, E2 (PRD 6.3, card AR03): classifies `router-fixture.v1` rows through `POST /auto_router/test_routing` (remote) or the in-process heuristic scorer (`--local`); writes a `classifier_fixtures` packet with the confusion matrix, macro-F1, over-escalation and under-routing against the E2 floor. |
| `modeleval/toolsafe.py` | Bucket 1 (PRD 4.2, card AR04): replays captured tool-bearing requests through aliases, N repeats; `PASS` only when every response carries a well-formed tool call; writes a `tool_safety` packet, the `bw_tool_safe` evidence. |
| `spike/` | P0 card AR01 artefacts: the spike proxy config and the heuristic v1 result on the legacy router rows (accuracy 0.43, under-routing 0.57, `docs/plan/auto-router-plan.md` 7.1). |
| `../../schemas/router-fixture.v1.json`, `tier-eval.v1.json` | Bucket 1 fixture contracts (PRD A.7); `model-eval.v1.json` carries the `classifier`, `tool_safety` and `shadow_eval` sections for those kinds. |

## Commands

```bash
cd tools/modeleval
pip install -r requirements.txt
python -m pytest -q                                     # what CI runs
python -m modeleval.legacy_import --src <legacy modeleval dir> --out fixtures/legacy   # regenerate fixtures
python -c 'import json,sys; from modeleval.packet import validate_packet; validate_packet(json.load(open(sys.argv[1])))' packet.json
# Prefer MODELEVAL_KEY in the environment. --key still works and prints a warning.
MODELEVAL_KEY="$KEY" python -m modeleval.router_fixtures --fixtures fixtures/router/legacy-smoke.jsonl --config spike/config.spike.yaml \
    --split smoke --proxy http://127.0.0.1:4010 --out packets/     # bucket 1 E2, remote
python -m modeleval.router_fixtures --fixtures FILE.jsonl --config CONFIG.yaml --split decide --local --out packets/
MODELEVAL_KEY="$KEY" python -m modeleval.toolsafe --fixtures captures/ --alias gemini-3-flash --alias grok-4.5 --proxy http://127.0.0.1:4010 --out packets/
```

## Rules of the road

- Evaluations write packets and open fleet PRs; they never write pins. The role alias in fleet
  `bootstrap/values/llm-proxy.yaml` is the only source of truth.
- Cost comes from `LiteLLM_SpendLogs` for the run's `eval-<run-id>` key. There is no price table.
- Nothing under `tools/**` may contain a tenant slug, tenant hostname or the legacy project id (CI
  layering law). `redact.py` assembles the platform domain at import time for that reason; do the same
  in tests.
- Packets and fixtures contain no prompt text beyond the task inputs themselves, which are redacted
  before they are committed.
