# Antigravity tool skills

## Harness workflow conventions

- Match task complexity to Antigravity session workflows when invoked interactively or via a dispatcher (#2323):
  - Small single-file bug fix: direct repro test -> minimal fix -> `make lint` + unit tests -> draft PR.
  - Multi-service or chart-plus-API change: decompose into focused units (`/plan` style), ship one focused PR per unit, and keep every new feature default-off until adopted.
  - Design ambiguity or security boundary decision: stop and surface concrete options (`awaiting:maintainer`) instead of guessing.
- Never use `cd` in shell commands; pass explicit working directories. Stop all spawned background processes and delete scratch temp files before exiting.
- Keep all reusable workflow knowledge in this repository (`docs/maintainers/`), never in ad-hoc local skills or private harness memory.

## Shared maintainer skills

Follow the repo-wide skills shared across all maintainer assistants before authoring, reviewing, or verifying changes:

- [Engineering guardrails and service contracts](../../engineering-guardrails.md) — Pulse client/server token boundary, `HUMAN_ROUTES` / `openapi.yaml` / `HUB_ROUTES` parity, double-gated MCP scopes, `fleetspend.js` rollup parity, targeted Biome + layering checks, and lesson distillation.
- [Release, chart adoption, and Merge Queue playbook](../../release-and-adoption.md) — `sf-evidence` PR body format, `gh run list`/`watch`, Merge Queue conventions, `build.yaml` `extraPaths` triggers, and chart-first schema adoption.
- [Testbed MCP diagnostics](../../testbed-mcp-verification.md) — read-only inspection of a testbed hub. Live upgrades and `Validation Spec` runs belong to the testbed Hub Admin Agent (`verify:testbed` / `hub-verify`).

## Antigravity-specific verification habits

- Prefer parallel read-only tool calls during discovery and keep `update_focus` / `update_steps` concise on multi-step edits.
- Keep cloud/cluster verification honest: when running in a sandbox without live cluster or scoped MCP access, document the exact post-deploy verification checklist for the Hub Admin Assistant or owner under `### Not checked`.
- Before opening a PR, run the targeted service suites plus `make lint test` (see [Engineering guardrails](../../engineering-guardrails.md#3-linting-secrets-and-layering-hygiene)).
