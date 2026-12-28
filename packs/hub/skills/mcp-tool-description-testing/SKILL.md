---
name: "mcp-tool-description-testing"
description: "Test + improve MCP tool descriptions with the eval-harness tool-testing loop: baseline, gated LLM rewrite, reviewable proposal. PROPOSE-only."
metadata:
  owner: hub-admin
  version: 1.0.0
  verification: fixtures/mcp-tool-description-testing.eval.yaml
  origin: "hub skills/auto; triage KEEP"
---

# MCP Tool-Description Testing Loop

Test and improve an MCP server's tool **descriptions** by exercising them against a
labeled query set, letting an LLM rewrite weak descriptions, and gating acceptance on
a *regression-aware* score check. PROPOSE-only — it never deploys.

The loop is a coding-runner job (`eval-harness`: engine `core.py`, `rubrics/*.py`,
`tool_testing/loop.py`) briefed through the Control API; the judge is the hub LiteLLM
proxy with the hub budget. The hub agent reads the digest and the proposal; it does not
run Python itself.

## When to Use

- A new or existing MCP tool's descriptions cause **wrong-tool / over-trigger**
  behavior (agents pick the wrong sibling tool, or fire a tool when they shouldn't).
- You want to A/B a description change with evidence before shipping it.
- **Judgment (learned the hard way):** this loop pays off on *genuinely weak*
  descriptions (terse, no when-NOT guidance, sibling overlap). On an already-good
  description (≥~0.95 baseline) the gains are marginal and the rewrite can *shuffle*
  failures (fix one tool, break another). Don't run it to polish good tools.

## Procedure

1. **Get the real descriptions (READ-ONLY).** Pull tool name + description + input
   schema from the server package source (`services/mcp/<server>/` and its `tools.yaml`
   with risk tiers) — NOT from the live server. The loop must never write to or restart a
   running MCP server.

2. **Write a rubric** `rubrics/<tool>.py` exposing `RUBRIC` with: `SEED` (dict of
   current per-tool description text, verbatim), `build_prompt(candidate, ex)`,
   `parse(raw)`, `mock(candidate, ex)` (deterministic keyword heuristic for CI),
   `score(ex, decision) -> (float, subscores, reason)`, `category(ex)`. Copy
   `rubrics/serpapi.py` as the template — match the 3-tuple score signature exactly.

3. **Build a dataset** `datasets/<tool>.jsonl`: representative queries for each tool
   INCLUDING the confusable sibling cases (e.g. invoices-vs-bills = receivable vs
   payable) and **negatives** (`expected_tool: none`) that must NOT trigger any tool.
   ~20 lines is enough to start.

4. **Baseline + failure digest:**
   `python3 tool_testing/loop.py --rubric <tool> --data datasets/<tool>.jsonl
   --backend litellm --out /tmp/base.json`
   Read the digest: it tells you *which* description is failing and *why*.

5. **Gated rewrite:** add `--rewrite --field <tool_name> --proposal-dir
   tool_testing/proposals`. The loop: rewrites that field from the failure digest
   (held to the building-an-mcp WHAT/WHEN/WHEN-NOT/sibling-disambig standard),
   re-evaluates, and applies the **hardened gate**.

6. **Read the verdict, not just the mean:**
   - `accepted-clean` — score improved AND zero new regressions. Safe to propose.
   - `review-regression` — net mean went up BUT it broke a previously-passing case.
     Human review required; do NOT treat as a win.
   - `rejected-no-improvement` — no gain; SEED kept.

7. **Ship (separate, human-approved step):** the proposal Markdown is attached to a PR
   against `services/mcp/<server>/` opened by a coding runner; CI builds and signs the
   image, the fleet pins the digest, and the governed gateway's `tools/list` for a canary
   tenant confirms the new text. The loop stops at the proposal.

## Pitfalls

- **Net-score gain can hide a regression.** This is the core lesson: a +0.02 mean
  that fixes 2 cases and breaks 1 is NOT a clean win. The gate now flags this as
  `review-regression`; never silently auto-accept on mean alone. (Found while piloting
  mcp-akaunting: a create_invoice rewrite over-mentioned "customer" and broke the
  list_contacts/customers routing.)
- **A "failure" may be a vague user query, not a bad description.** If the model
  picks the right tool but can't fill required args because the *query* didn't supply
  them, the description is fine — don't rewrite to chase it.
- **Mock vs. real judge diverge.** The `mock` backend is keyword-heuristic — good for
  plumbing/CI only. Trust the `litellm` backend for real verdicts; it reads intent
  the mock can't.
- **Never touch the live server.** Read descriptions from source; the loop is
  PROPOSE-only by design.
- **LiteLLM judge:** the runner uses the hub LiteLLM proxy with the hub virtual key injected by the platform (never a key in the skill or the brief), temperature 0, the `review` lane model.

## Verification

- Baseline runs and emits a per-failure digest with reasons.
- Rewrite path produces a proposal file with Status (one of the three verdicts),
  Fixed list, and New-regressions list.
- A known-weak description (serpapi SEED) yields `accepted-clean` with a real fix; a
  known-good one (akaunting SEED 0.981) yields `review-regression` or
  `rejected-no-improvement` — proving the gate discriminates.

