# Status: Phase 6 hub agents (2026-09-21)

Plan Section 8, PRD 9.2/9.3/11/12.2/12.4, ADR-001/003. Fleet-side record (identities, secrets,
cron disposition, proposals): your-org-fleet `docs/migration/hub-agents.md`.

## Decision: the hub gateway has no kubectl

PRD 11 and the plan asked for read-only kubectl through a `hub/gateway` KSA. Phase 6 ships the
hub gateway with **no Kubernetes token and no kubectl at all**: the pod runs as KSA `hub/gateway`
(the identity Terraform binds to `hub-gateway@`, verified with `get-iam-policy`), the projected
API token is mounted only in the sidecar container (directives, telemetry, backups), and hub
personas read cluster state through the Control API (`telemetry`, `tenants`, `audit`) and change
it through PRs (Control API `runners` + GitHub App). `kubectl auth can-i --list` for every hub
persona identity is therefore empty by construction; the pack's `k8s-read` MCP server is not
deployed and is recorded as a follow-up only if a persona skill proves to need it.

## What shipped (PRs)

| Item | Where | State |
|---|---|---|
| axle-spoke hub mode (`hub.enabled`): namespace = slug, pod SA `gateway`, platform ClusterSecretStore with `platform--hub-agents--<KEY>`, `tests/test_hub_mode.sh` | earlier change | merged; published as axle-spoke `0.0.0-dev.20260921063739` (pinned on fleet main) |
| axle-hub `runners.*` (KSA `runner`, Role/RoleBinding for the Control API in `runners`, default-deny + DNS + platform + public-443 egress, `ConfigMap/control-api-runner-job` `job.json`), `controlApi.reviewer.*`, `controlApi.tenants[].namespace`, `chat.network.agentIngress`; axle-platform admits `runners` to the control-api/llm-proxy ingress allows | earlier change | merged; axle-hub `0.0.0-dev.20260921064312` pinned on fleet main; axle-platform `0.0.0-dev.20260921113008` pin = |
| `services/runner` image (node 24 + git + gh 2.76.2, claim -> clone -> ops -> push -> PR -> result; token only via git extraheader; redacted logs) | earlier change | merged; built `runner@sha256:623323ac79f724de3fcb045abf73c24934c08a02f57081d7f606d172a44bb6e8` (Cloud Build e2746842 from main c7ffc3c, cosign-signed) |
| Control API: token kinds `hub`/`tenant`/`hub-agent`/`runner`, roles -> scopes (`src/scopes.js`), `requireScope`, `POST /api/tokens`, tenant `namespace` override, `runners` (Job from the chart template, repo-scoped App token per job, audit with requester/Job/PR), `reviews` (routine-path policy, auto reviewer on LiteLLM alias `reviewer`, PR review posted as the App attributed to the governance persona, manual `decision` route), 63 tests, OpenAPI 37 paths | earlier change | open; built `control-api@sha256:47fdc6da983933db30402adc18f04127b0996e3c600ccc22211556c78f82147f` (Cloud Build 3e022d5c from the PR commit 945f38a, cosign-signed) |
| Fleet: `bootstrap/hub-agents.yaml` + `hub/agents-values.yaml` (hub pack 0.1.0 digest, signature on, gateway `511fc0df…` with the Mattermost plugin and MemPalace, six persona bot accounts, per-persona token env, LiteLLM key `hub-agents`, sidecar backups to `example-project-b-hub-backups`, standard profile bumped to 2/6 GiB + `--max-old-space-size=4096`), `hub/values.yaml` (tenant `hub` ns `hub`, Control API image, runners, reviewer, agents ingress), `docs/migration/hub-agents.md` | earlier change | open; depends on image and |

Merge order once CI runs again: -> -> -> (this doc).

## Staged outside git (Secret Manager, LiteLLM, Mattermost; no values printed)

- Mattermost bots on hub-chat (team `brightwire`, in town-square): `carlos-admin`, `sonya-support`,
  `mateo-reliability`, `diego-deployment`, `miguel-modelops`, `gabriela-governance` (user create +
  convert --bot + token generate, mmctl --local). Tokens: `platform--hub-agents--MM_BOT_TOKEN_{MAIN,
  SONYA_SUPPORT,MATEO_RELIABILITY,DIEGO_DEPLOYMENT,MIGUEL_MODEL_OPS,GOVERNANCE}`.
- `platform--hub-agents--{GATEWAY_AUTH_TOKEN,MCP_TOKEN}` (random), `platform--hub-agents--LLM_PROXY_KEY`
  (LiteLLM key alias `hub-agents`: `default`, `gemini-2.5-pro`, `gemini-2.5-flash`, `text-embedding-005`,
  500 USD / 30d, tag `tenant:hub`; chat completion on `default` verified 200),
  `platform--control-api--REVIEWER_LLM_KEY` (alias `reviewer`, `gemini-2.5-pro` + key-level alias
  `reviewer` -> `gemini-2.5-pro`, 50 USD / 30d; `model: reviewer` verified 200).
- Control API: tenant `hub` registered (`POST /api/tenants`), sidecar token minted and stored as
  `platform--hub-agents--CONTROL_API_TOKEN` (audit `token.minted` on tenant `hub`; `objectUri` null:
  `control-api@` cannot write `example-project-b-hub-audit`, Postgres mirror only, see proposals).
- Legacy hub memory staged and redacted: `MEMORY.md` (7,096 B) + 78 `memory/**/*.md` (1.23 MB) for
  Carlos, 22 specialist memory files (sonya 1, mateo 16, diego 2, miguel 3; no specialist had a
  `MEMORY.md`), `tools/migrate/lib/redact.py --tree`: 102 files, 42 credential-shaped strings
  replaced, nothing else changed. Sessions and `archive/` not copied. Import Job script ready
  (`import-state.sh` pattern: digest-pinned `module-tools`, pod affinity to the gateway, tar +
  sha256 verification, restart directive).

## Blocked on GitHub Actions (org billing) — not done yet

GitHub Actions stopped starting jobs for the org during this phase (every required check fails in
2 s), so nothing merged after and nothing new reached the cluster. Local equivalents ran
and are recorded in each PR body (`npm test` 63/63, chart tests, `helm template` + kubeconform of
both hub renders, yamllint, layering-law grep, gitleaks CLI). Remaining once the three PRs merge,
in order: (1) Control API rolls to the Phase 6 image; mint the six persona tokens
(`POST /api/tokens {kind: hub-agent, persona, role}` -> `platform--hub-agents--CONTROL_API_TOKEN_<PERSONA>`);
(2) `Application/hub-agents` syncs, ESO fills `gateway-tokens`, pod Running with `verify-pack`
green and six agents listed; (3) run `/tmp/hub-mem-import.sh` (staged tree + MemPalace palace to
`/state/workspace`, `/state/workspace/personas/<id>`, `/state/mempalace/palace`), restart directive,
recall test (`openclaw agent --agent main -m …` on three facts: legacy hub identity line, the five
active spokes, the 2026-09-11 cost audit); (4) as Carlos `POST /api/runners` with the one-line
`docs/migration/README.md` note -> fleet PR -> reviewer approval -> merge; audit trail
`runner.created/claimed/succeeded` + `review.requested/posted`.

## Findings

1. Canary on gateway `511fc0df…`: the Mattermost channel connects (`connected as @axle-agent`) and
   then exits with `openChannelIngressQueue is only available for trusted plugins in this release
   … origin "config"; reason=record-missing`, auto-restarting 10 times. The plugin baked under
   `/axle/plugins-builtin` is loaded with origin `config`, not from the trusted registry. Hub
   values enable the channel (harmless while it fails; the gateway stays Ready) but bots will not
   post until the gateway-image owner registers the plugin as trusted. Ready-except-channel.
2. `pipx`/`yamllint` brace style: flow mappings need `{a: b}` (no inner spaces) under the fleet's
   yamllint config; fixed before push.
3. The `your-org-agent` App carries installation-wide `administration: write`; PRD 9.2 wants
   contents + PR only. Merge safety today = branch protection + Control API never calling merge.

## Proposals (needs-apply / follow-ups)

- IAM: `control-api@` objectCreator on `example-project-b-hub-audit` (hub audit stream to GCS).
- IAM: WI `hub/sidecar` -> `hub-gateway@` (optional; would let hub mode keep the `sidecar` SA name).
- GitHub App permissions narrowed; branch protection to 1 approval with the reviewer counted for
  routine paths after a soak.
- `control-api` MCP server for the hub pack (per-persona token from env); `k8s-read` only if needed.
- LLM-driven runner tasks (v1 is deterministic `append-line`/`write`/`replace` ops).
