# Claude Code tool skills

## Worktree workflow

- Isolate every task in its own `git worktree` so concurrent Claude Code sessions never collide on working-tree files or git index locks.
- Remove the worktree after pushing the draft PR (`git worktree remove ../wt-issue-<N>`).

## Verification commands

- Full lint gate (blocking in CI): `make lint`
- Full test suite: `make test`
- Targeted service suites:
  - Control API: `node --test services/control-api/test/<file>.test.js`
  - MCP Edge: `node --test services/mcp-axle/test/<file>.test.js`
  - Governed Gateway: `npm --prefix services/governed-gateway test`
  - Pulse: `npm --prefix services/pulse test`
  - Charts: `make test-charts`

## Pre-PR self-review checklist

1. Confirm zero tenant slugs, customer hostnames, project IDs, or real credentials appear anywhere in the diff (`make lint` checks layering; avoid high-entropy synthetic token strings that trip `gitleaks`).
2. Confirm every commit has a valid `Signed-off-by:` trailer (`git log -n 5 --format=%B`).
3. Confirm the PR is opened as **Draft** targeting `main` from an `agent/claude-code/*` branch with `## What changed for users` and `## Verification evidence` (`Repro / test:`, `VERIFY:`, `Blast radius:`).

## Shared maintainer skills

- Follow [Engineering guardrails and service contracts](../../engineering-guardrails.md) for Control API/OpenAPI route parity, double-gated MCP scopes, Hub Pulse client/server token boundaries, `fleetspend.js` rollup parity, and lesson distillation.
- Follow [Release, chart adoption, and Merge Queue playbook](../../release-and-adoption.md) for `sf-evidence` PR sections, `gh run list`/`watch`, `build.yaml` `extraPaths` triggers, and chart-first adoption.
- Follow [Testbed MCP diagnostics](../../testbed-mcp-verification.md) for read-only inspection of a testbed hub. Author a `Validation Spec` on the issue; the testbed Hub Admin Agent runs it after `verify:testbed`.
