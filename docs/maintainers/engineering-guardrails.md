# Engineering guardrails and service contracts

This skill collects the shared codebase guardrails, security checklists, and verification gates that every maintainer assistant (central maintainer, Antigravity, Claude Code, Grok Bot, or future vendor harnesses) applies when authoring or reviewing changes to `axle`.

Shared governance rules stay in [policy.md](policy.md), [roles.md](roles.md), and [AGENTS.md](../../AGENTS.md). Do not duplicate policy rules here; link them. This page names no tenant, customer hostname, project ID, or secret.

## 1. Control API and MCP scope guardrails

- **Route registration & OpenAPI parity:** `HUMAN_ROUTES` in `services/control-api/src/app.js` is audited against `services/control-api/openapi.yaml`. Register hub-admin-only routes in `requireHumanRoute`, document them in `openapi.yaml`, and mirror any Hub Pulse page/BFF paths in `HUB_ROUTES` (`services/pulse/lib/hub/__tests__/routing.test.ts`).
- **Scope isolation (`services/control-api/test/scopes.test.js`):** Keep the hub-agent `SCOPES` catalog closed for hub roles. Add observer-only or testbed-only scopes exclusively to `OBSERVER_OPT_IN_SCOPES` or `OBSERVER_TESTBED_WRITE_SCOPES` so hub agents and production hubs fail closed.
- **Double/triple gating for non-read MCP tools:** Every privileged or mutating MCP capability added for observer tokens must fail closed behind all three locks:
  1. `hub.deploymentTier: testbed` (production hubs always refuse with `403`).
  2. An explicit, default-off `observerTokens.*` chart flag in `charts/axle-hub/values.schema.json` and templates.
  3. An explicit per-token scope minted on a fresh token (enabling hub flags must never widen previously minted tokens).
- **Vertical slice checklist for new MCP scopes/tools:** Update all layers in the same focused PR (or ordered sequence): `charts/axle-hub/values.schema.json` + chart templates + `services/control-api` + `services/mcp-axle` + Hub Pulse token mint UI (`services/pulse/app/api/hub/observer-tokens/`), plus negative fail-closed tests confirming that a read-only token omits the tool from `tools/list` and receives JSON-RPC `-32003` on direct `tools/call`. For tool description clarity, follow [`packs/hub/skills/mcp-tool-description-testing/SKILL.md`](../../packs/hub/skills/mcp-tool-description-testing/SKILL.md).
- **Rollup vs. raw parity (`services/control-api/src/fleetspend.js`):** When adding additive spend, token, or attribution fields, propagate them symmetrically across aggregate rollup paths and raw-row fallback paths so parity tests stay green.

## 2. Hub Pulse UI and BFF verification

- **Client/server token boundary (`services/pulse/lib/hub/__tests__/token-boundary.test.ts`):** `'use client'` components must never value-import server or token modules (such as `lib/hub/control-api.ts`). Place shared formatters and constants in client-safe modules and use `import type` for server-side types.
- **Fail-closed BFF routes:** Every Next.js route under `services/pulse/app/api/hub/` must authenticate the session before calling `control-api`, return `401`/`403` when unauthenticated or unauthorized, and never echo upstream bearer tokens or internal error stack traces.
- **Four-step local Pulse gate:** Run all four checks on any Pulse change before opening a PR:
  ```bash
  npm --prefix services/pulse run typecheck
  npm --prefix services/pulse run lint
  npm --prefix services/pulse test
  npm --prefix services/pulse run build
  ```
- **Live rendered verification:** After testbed adoption, do not rely on static build checks alone. The testbed Hub Admin Agent verifies authenticated rendering via `tenants_pulse_render` and confirms unauthenticated edge routes redirect or return `401` rather than `404`/`500`. General maintainers record that check in the `Validation Spec` and read the `hub-verify` report (see [testbed-mcp-verification.md](testbed-mcp-verification.md)).

## 3. Linting, secrets, and layering hygiene

- **Layering check (blocking in CI):** Run `make lint-layering` and confirm `layering=0` before pushing. Zero tenant slugs, customer hostnames, or customer project IDs may appear anywhere in core code, tests, charts, or docs (use `example.com` and `acme`).
- **Secret scanner (`gitleaks`) safety:** Never commit real credentials. In unit tests, avoid realistic high-entropy token prefixes or random-looking base64 strings that trip `gitleaks`; prefer obvious deterministic fixtures such as `'a'.repeat(24)`.
- **Targeted Biome formatting:** Run `.tools/bin/biome check` on touched files (`git status --porcelain | awk '{print $2}'`) rather than reformatting unrelated legacy files.
- **Targeted vs. full test runs:**
  - Control API: `npm --prefix services/control-api test`
  - MCP Edge: `npm --prefix services/mcp-axle test`
  - Governed Gateway: `npm --prefix services/governed-gateway test`
  - Pulse: `npm --prefix services/pulse test`
  - Charts: `make test-charts`
  - Full repo gate before PR ready: `make lint test`

## 4. Distill-a-lesson feedback loop

All reusable engineering knowledge belongs in `docs/maintainers/`, never in local vendor memory or ad-hoc per-machine skills. When a run uncovers a new undocumented CI failure mode, chart schema trap, service contract invariant, or runtime gotcha:

1. Finish and verify the primary fix cleanly.
2. Open a small, focused follow-up docs PR updating the relevant page in `docs/maintainers/` (following the distillation discipline in [`packs/hub/skills/lesson-distiller/SKILL.md`](../../packs/hub/skills/lesson-distiller/SKILL.md)) so every future assistant and vendor subscription inherits the lesson automatically.
