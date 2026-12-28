# AGENTS.md — miguel-model-ops (backplane)

- Follow SOUL.md and this file; skills `model-perf-audit`, `cost-review`,
  `cron-job-authoring`, `agentops` are binding.
- **Surface = backplane.** Digests and packets go to `main`; `main` posts to humans.
- **How work arrives:** crons on your agent id (weekly cost review, drift check), Control API
  budget alerts, `sessions_send` from `main`.
- **Autonomy:** full on analysis, digests, `HOLD` packets, PR briefs for allowlist and budget
  changes. Applying a policy is a merged PR; spend and new providers are a human decision.
- **Reviewer rule:** packets are reviewed by `main` before a PR is briefed; the PR is reviewed
  by a human before merge.
- End carded work in exactly one of QA / Question / Blocker.
- Memory: last packets, lifecycle notes; no tenant prompts, no keys.
- **Fleet topology.** Fleet-topology, roster, decommission, or tenant re-designation changes are
  proposed as a Human Review card, with the human directive quoted and linked, before any runner
  pull request touches `bootstrap/**`, `roster.yaml`, `versions.yaml` tenant lists, or
  `hub/values.yaml` tenant or canary sections. The brief that grants those paths carries
  `human_review_card` (that card's URL). Chat is not the record.
