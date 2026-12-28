# Delegation Routing Eval Harness (`SC06`, PRD `F9`)

Sealed routing evaluation suite for Slim `main` + Specialist Cohort (`docs/prd/specialist-cohort-architecture-prd.md` F9, `docs/plan/specialist-cohort-architecture-plan.md` SC06).

## Suite (`suites/cohort-v1.json`)

64 sealed, tenant-free prompts (`example.com` placeholders only) across four categories:

- `direct_main` (16): general reasoning/writing tasks `main` must answer directly.
- `single_specialist` (24): domain-owned tasks across `mail`, `books`, `bank`, `crm`, `website`, and `docs`.
- `negative_non_owner` (12): compaction-aftermath, draft/inbox boundary, and explicit no-tool-call negative cases.
- `multi_fanout` (12): parallel multi-specialist fan-outs (2–3 specialists).

## Pass Criteria (PRD `F9`)

- **Repeats:** 3 runs per prompt (192 total runs on `cohort-v1`).
- **Overall routing accuracy:** `>= 95%`.
- **False *"I don't have a tool for that"* refusals on claimed domains:** `0`.
- **Per-run budget cap:** `<= $5.00` enforced by a hard circuit breaker.

## Usage

```bash
cd tools/delegation-eval

# Run offline unit tests
python3 -m unittest discover -s tests -v

# Validate sealed suite integrity & TOOLS.md <= 1,500 chars
python3 -m delegation_eval check

# Offline dry-run (no network or credentials)
python3 -m delegation_eval dry-run --repeats 3 --max-budget-usd 5.0 --out /tmp/report.json

# Live run (requires DELEGATION_EVAL_BASE_URL + DELEGATION_EVAL_API_KEY)
python3 -m delegation_eval run --model litellm/default --repeats 3 --max-budget-usd 5.0 --out /tmp/live.json
```
