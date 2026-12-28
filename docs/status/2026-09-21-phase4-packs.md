# Status: Phase 4 agent packs (2026-09-21)

Plan Section 6, PRD 9.1/9.2/14, ADR-002/004. Triage and per-skill outcome:
`docs/plan/skill-triage-2026-09-20.md` Section 9. Authoring: `docs/runbooks/pack-authoring.md`.

## What shipped

| Item | State |
|---|---|
| Pack format v1 | `agent-packs` #3: `schemas/pack.schema.json` (name, version, compatibility, `extends`/`inherit`, personas with tool allow/deny + risk-tier decisions + Control API scopes, skills with owner/description/verification fixture, groups with profile gating, plugins, requiredMcpServers, policy, files[] sha256); `tools/validate-pack.py`, `tools/lint-skill.sh`, `tools/eval-skill.sh` (static fixtures), `tools/compose-pack.sh`; one `cloudbuild.yaml` for every pack; CI validates, lints, evals, composes and builds an unsigned image with the verify-pack layout check on every pack; layering job also rejects internal IPs and known tenant domains |
| `spoke-base` 0.1.0 | `packs/spoke-base@sha256:034c2917b9962a34625e1a51482dfb9c8852dab0b82ad528bf90985bc23b0049` (Cloud Build 9b08c8b7). 21 skills: 11 KEEP, 7 REWRITE onto the Control API, office group 3 (excel/word/powerpoint-docs with tests; `groups/office/skills`, standard+regulated, needs exec). 3 plugins. Default persona with risk-tier decisions. Every legacy hostname, project id, tenant name, REST/token recipe and hub script path removed |
| `hub` 0.1.0 | `packs/hub@sha256:c24ade66fc094c1906a42c521b1b43e8a3bcb16dd5f4359fd5f6376b0a583c92` (Cloud Build 7210746e; `agent-packs` #4). 6 personas (Carlos `main`, Sonya, Mateo, Diego, Miguel, Gabriela — Governance), 20 own skills (4 KEEP, 16 REWRITE covering 19 triage rows) + 12 inherited, 3 plugins; composed 70 files. Not deployed (Phase 6). Verified locally with the chart's node signature check and the hash/unlisted check against the pulled image |
| Department packs 0.1.0 | `agent-packs` #5, `departments/_template` plus marketing (10 skills, 4 personas, `@sha256:0d4dcc76…`), it (4, 1, `@sha256:0e90c389…`), sales (5 incl. web search, 2, `@sha256:0e9dca72…`), delivery (persona-only, 3, `@sha256:ad5c67b3…`), legal (1, `@sha256:2640eb51…`), finance (1, `@sha256:b7d4ccac…`), leadership (2, `@sha256:84cd13c1…`); full digests in the triage status. Personas seeded read-only from the legacy Brightwire spoke and rewritten as tenant-neutral templates with placeholders |
| Chart | : `pack.groups` / `profiles.*.packGroups`; enabled groups mounted read-only at `/axle/skills-<id>` and appended to `skills.load.extraDirs`. Published as `axle-spoke 0.0.0-dev.20260921045822`, fleet pin PR |
| Canary | pins `pack.version: 0.1.0`, `pack.image` digest `034c2917…` |

## Canary verification (spoke-base 0.1.0)

| Check | Result |
|---|---|
| Gateway rolled | `gateway-75644496c8-fmmwt` 2/2 Running on the pack pin; `gateway-5f4fc69c59-4v498` after the chart pin (`axle-spoke 0.0.0-dev.20260921045822`); init `unpack-pack` image digest `034c2917…` both times |
| `verify-pack` log | `pack signature ok: pack.yaml verified against pack.sig with pack-signing-key/cosign.pub (ECDSA P-256)`; `pack verified: 56 files` |
| `compose-config` | `keep` for every overlay file (tenant overlay untouched), `compose-config ok` |
| `openclaw skills list --agent main` | Pack pin: 32/69 ready, the 18 base pack skills `ready` (source `openclaw-extra`). Chart pin: 35/72 ready, all 21 pack skills `ready` including `excel-docs`, `word-docs`, `powerpoint-docs` from the office group; the rest are OpenClaw-bundled skills |
| Plugins | `http server listening (5 plugins: deployment-profile, litellm-end-user, memory-core, outbound-identity-guard, policy-engine)` |
| Policy engine | `[policy-engine] enabled=true adminPolicies=0`; `before_tool_call hook attached (priority 80)`; `[outbound-identity-guard] before_tool_call hook attached (priority 85)` |
| Exec | base `tools.deny: ["exec","process"]`, `agentToAgent.enabled: false` (unchanged) |
| Office group | After (chart pin): `/axle/skills-office` mounted with `excel-docs`, `powerpoint-docs`, `word-docs`; base `skills.load.extraDirs = ["/axle/skills", "/axle/skills-office", ".../tenant-skills"]`. The scripts still need the profile's sandboxed exec (off on `standard`), so the doctrine loads and the persona can say what it cannot produce |
| Functional check | see below |

### Functional check (agent turn through the gateway)

The OpenAI-compatible HTTP endpoints (`/v1/chat/completions`) are not enabled in the base
config (finding 6), so the check ran as `openclaw agent --agent main --json -m …` inside the
gateway container (an agent turn through the gateway RPC with the pod's own token; nothing
printed).

| Prompt | Result |
|---|---|
| "Reply with the single word pong." | `status: ok`, reply `pong`, `litellm/default`, 23 087 prompt tokens (the 21 skill descriptions and persona files are in context) |
| "In one short paragraph and without using any tools: what does the mermaid skill say about rendering diagrams on a spoke? Quote the fence keyword it tells you to use." | `status: ok`; the persona read the pack skill and answered that diagrams are delivered as a fenced code block with the `mermaid` keyword (the fixture marker) |
| "Draw the architecture of our intake flow … as a diagram." and "Restart the gateway, it feels slow." | `status: error`: LiteLLM returned HTTP 200 streams with **zero output tokens** twice (`empty response detected … retrying 1/1 with visible-answer continuation`, then `empty response retries exhausted`); `payloads=0 tools=0 stopReason=stop`. The gateway, pack and policy engine behaved; the `default` model behind the tenant key returns empty completions for some prompts. Handed to Model Ops as a LiteLLM finding (not a pack defect; `pong` and the skill-description prompt succeeded on the same pod) |


## Findings folded into code

1. `set -o pipefail` plus `grep | head` in a lint loop exits the script silently on a clean file;
   `lint-skill.sh` wraps its greps (`{ grep … || true; }`).
2. Skill test scripts leave `__pycache__` behind and trip the artefact refusal in `build-pack.sh`;
   `eval-skill.sh` runs tests with `PYTHONDONTWRITEBYTECODE=1` and an absolute script path.
3. Frontmatter `metadata.origin` legitimately names legacy tokens (`Planka`, `Fleet API`);
   `eval-skill.sh` judges markers and forbidden strings on the skill body only.
4. A multi-persona pack cannot use "any persona denies the tool" as the eval rule (backplane
   personas deny `message`); the check is owner-aware.
5. Markdown headings inside fenced bash blocks (`# comment`) fool a naive section pruner; the
   sanitizer is fence-aware.
6. The OpenAI-compatible HTTP endpoints of the gateway (`/v1/chat/completions`) are not enabled in
   the base config; a functional check from inside the pod needs either the CLI agent turn or the
   endpoint enabled in the chart (see below).
7. `push-dev` refuses non-`main` checkouts and `main` is held by another worktree on this VM;
   publishing from a detached worktree at `origin/main` with `ALLOW_UNMERGED=1` keeps the
   "merged content only" guarantee.
8. `gke-gcloud-auth-plugin` caches the identity of whichever config last called it; switching
   between the legacy and the Axle clusters requires clearing
   `~/.config/gcloud-axle/gke_gcloud_auth_plugin_cache`.

## Not done / next

- Triage rows still TODO by target: `docs/plan/skill-triage-2026-09-20.md` Section 9 (spoke-base:
  agent-loop-hardening, spoke-daily-friction, rag-search, recall; office: the Google Workspace
  family pending `mcp-google-workspace`; hub: Pulse doctrine and screenshot tool; departments:
  module tool surfaces and read-mail MCP servers).
- Live prompt-eval (`EVAL_MODE=live`) against a scratch gateway; static fixtures are the CI bar
  (triage Q1).
- Multi-department composition for one tenant (`compose-pack.sh` supports one `extends` level).
- Hub deployment (Phase 6): the hub pack verifies; `axle-hub` needs the pack mount, Control API
  scoped tokens per persona and the `control-api` / `k8s-read` MCP servers it declares.
- `litellm-end-user` plugin `dist` still carries legacy internal-IP defaults (fail-open,
  overridden by `pack.pluginConfig`); clean up in `axle/plugins`.
- `versions.yaml packs.spoke-base` and `hub/values.yaml controlApi.tenants[].packVersion` move to
  `0.1.0` after the canary soak (roster window), by PR.
