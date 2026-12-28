# Axle MCP hub runners enabled (2026-10-07)

Hub admins can brief coding runners through Axle MCP (`runners_create`, `runners_get`, `runners_list`).

- Code: brightwire-ai/axle#726 (POST /api/hub/runners, PRD operator-mcp-decisions N3a).
- Fleet: your-org/fleet-repo#833 (hubRunners on, `human` on the axle repo policy) and your-org/fleet-repo#835 (hub chart 0.0.0-dev.20261007134834).
- Guardrails: a repo is refused unless its RUNNER_REPO_POLICIES entry names principal `human`; every PR is a draft with review on; the actor is `human:<email> via <client>`.
- This note was itself opened through `runners_create` as the live acceptance check for card AXM-RW.
