# Unified Model Subscriptions & Failover Plan (Spokes, Hub Agents, and Hub Admin Assistant)

**Status:** Proposed implementation plan
**Owner:** Platform engineering
**Related:**
- `docs/plan/haa-openwebui-delivery-pilot-plan.md` (HAA Open WebUI delivery & multi-subscription failover)
- `docs/prd/haa-chat-front-door-prd.md` (HAA security & front-door requirements)
- `docs/adr/ADR-018-hub-admin-environments-and-msp-commissioning.md` (Hub Admin VM isolation boundaries)
- `services/control-api/src/modelauth.js` (`model-auth v1` contract & subscription default-model picker C90.1)
- `services/pulse/components/hub/model-auth-view.tsx` (Hub Pulse `/models` unified view)

---

## 1. Problem & Goal

Axle already ships a mature, token-safe **`model-auth v1`** framework (`services/control-api/src/modelauth.js`, `services/control-api/src/directives.js`, `services/pulse/components/hub/model-auth-view.tsx`, `services/pulse/components/subscription-model-picker.tsx`) that manages AI model subscriptions for **Hub Agents (`hub`)** and **Spokes (`<tenant-slug>`)** from Hub Pulse `/models`:

- One-click **Sign in / Sign out / Refresh / Clear cooldown / Probe** via the `model-auth` directive lane (tokens stay strictly on the runtime; never stored in Control API or Pulse).
- Live **available-model discovery** (`models`, `gatewayModels`, `defaultModel`) and a **Subscription Default-Model Picker** dropdown (`POST /api/tenants/:slug/model-auth/default-model/save`) that updates and merges the one-key fleet config when CI is green.
- Per-provider state (`ok`, `cooldown`, `signin-required`, `expiring`), quota summary, cooldown countdown, and audit logging with zero secret leakage.

When Hub Pulse `/assistant` shipped (`services/pulse/components/hub/assistant-view.tsx`), Panel 3 ("AI Model Subscriptions") introduced a **parallel, fragmented subscription view** for the Hub Admin Assistant (HAA):
- Its Connect buttons dispatched directives to the in-cluster `hub` gateway rather than to `axle-assistant` running in the isolated Hub Admin VM (`axle-runtime`).
- Cursor Agent and Claude Code were marked `cli-only` (copy-paste SSH commands instead of in-Pulse sign-in flows).
- The Up/Down failover controls only rendered a YAML preview snippet and did not persist failover order or per-subscription primary model selection.

### Goal
Consolidate **all** AI model subscription management — **Spokes**, **Hub Agents**, and **Hub Admin Assistant (`hub-assistant`)** — into **one shared `model-auth` framework and one primary Hub Pulse home (`/models`)**, eliminating duplicate UI/protocol logic while adding:
1. Headless, zero-relay in-Pulse sign-in for **Cursor Agent**, **Claude Code**, and **OpenAI Codex** on `hub-assistant` (in addition to existing **OpenAI** and **xAI** on `hub` and spokes).
2. The same **live primary-model dropdown picker** (`SubscriptionModelPicker`) per signed-in subscription on `hub-assistant`.
3. Persisted **failover priority order** across signed-in subscriptions (editable and saveable directly from Hub Pulse, applied dynamically by `axle-assistant` without manual `config.json` edits).
4. Optional **Axle MCP** device-code sign-in status/action alongside subscription auth so commissioning a Hub Admin VM never requires manual loopback port relays.

---

## 2. Target Architecture

### 2.1 One Target Model (`hub-assistant` alongside `hub` and `<slug>`)

Extend the `model-auth v1` target registry in `services/control-api` with one reserved virtual target:

| Target (`slug`) | Runtime Location | Directive Transport | Status Publisher | Config Persistence |
|---|---|---|---|---|
| `<tenant-slug>` | In-cluster spoke pod (`spoke-<slug>`) | K8s ConfigMap annotation (`axle.dev/model-auth-directive`) | Spoke sidecar (`tenant` token) | `spokes/<slug>/values.yaml` (`sidecar.modelAuthChain.*`) |
| `hub` | In-cluster hub gateway (`hub`) | K8s ConfigMap annotation (`axle.dev/model-auth-directive`) | Hub sidecar (`hub` / `hub-agent` token) | `hub/agents-values.yaml` (`sidecar.modelAuthChain.*`) |
| `hub-assistant` | Isolated Hub Admin VM (`axle-runtime`, zero K8s creds) | **HTTP pull** via `mcp-axle` (`service-account` `axle-responder-*`) | `axle-assistant` poller (`service-account` `axle-responder-*`) | Control API DB table (`assistant_model_prefs`) + optional fleet policy sync |

**Key invariant (ADR-018):** `axle-assistant` runs strictly as `axle-runtime` with no Kubernetes credentials and no inbound network ports. Switching `hub-assistant` directives from K8s ConfigMap annotation to **outbound HTTPS pull** keeps the Control API directive state machine, audit trail, rate limits, TTLs, and Pulse UI 100% unified.

### 2.2 Supported Auth Flows in One `model-auth` Directive Contract

Extend `AUTH_CHOICES` and progress stages in `services/control-api/src/modelauth.js` and `services/pulse/components/model-auth-device-code.tsx`:

| Auth Choice | Provider | CLI / Runtime Command | Flow Mode | Verification Host Allowlist |
|---|---|---|---|---|
| `openai/openai-device-code` | `openai` / `codex` | Gateway sidecar OR `codex login --device-auth` | `device-code` (user code + URL) | `openai.com`, `chatgpt.com` |
| `xai/xai-oauth` | `xai` | Gateway sidecar | `device-code` (user code + URL) | `x.ai` |
| `cursor/cursor-browser-link` | `cursor` | `NO_OPEN_BROWSER=1 cursor-agent login` | `browser-link` (clickable URL; CLI polls vendor) | `cursor.com` |
| `claude/claude-code-oauth` | `claude` | `claude auth login --claudeai` | `code-paste` (clickable URL + one-time code pasted in Pulse) | `claude.ai`, `anthropic.com` |

#### One-Time Code Paste-Back (`code-paste` flow for Claude Code)
Because `claude auth login --claudeai` in a headless environment displays a `claude.ai` URL whose callback page shows a one-time confirmation code to paste into the CLI:
1. `axle-assistant` starts `claude auth login --claudeai` (with `BROWSER=echo` / no GUI), extracts the `https://claude.ai/...` URL, and posts progress `{stage: "awaiting-code", verificationUrl}`.
2. Hub Pulse displays the clickable sign-in button + a single **Paste confirmation code** input box.
3. Submitting the code calls `POST /api/hub/model-auth/hub-assistant/directives/:id/code` (hub-admin human only, CSRF-checked).
4. Control API holds the one-time code strictly in an ephemeral single-read slot (TTL ≤ 180 s, never logged, never audited, never returned to browsers).
5. `axle-assistant` consumes the code once via `POST /api/tenants/hub-assistant/directives/:id/consume-code` (returns `200` once then deletes it), writes it to `claude auth login`'s stdin, and posts `{stage: "saving"}` → `done`.
6. The resulting OAuth session stays strictly inside `/home/axle-runtime` on the VM.

### 2.3 Unified Model Picker & Failover Order

1. **Per-Subscription Available Models (`models` + `defaultModel`):**
   - `axle-assistant` reports each configured harness (`cursor`, `claude`, `codex`) inside `PUT /api/tenants/hub-assistant/model-auth/status` using the same provider shape as `model-auth v1`:
     - `status` (`ok` / `signin-required` / `cooldown` / `expiring` / `missing`)
     - `accountEmail` (when available from CLI status, visible to hub admins only)
     - `cooldownUntil`, `quota`
     - `models`: live list of selectable model IDs queried from the signed-in CLI (with safe static fallback per CLI if the CLI has no list command)
     - `defaultModel`: currently active model override for that harness
     - `priority`: 1-based rank in the failover order
2. **Unified Save Actions (Hub Admin Only):**
   - **Primary model per subscription:** Reuses `POST /api/tenants/hub-assistant/model-auth/default-model/save` (same endpoint and `SubscriptionModelPicker` component used by `hub` and spokes!).
   - **Failover order:** New route `PUT /api/tenants/hub-assistant/model-auth/failover` (accepts ordered array of provider IDs, e.g. `["claude", "cursor", "codex"]`, validated against known HAA providers).
   - Both preferences persist in Control API (and are returned in every `GET /api/hub/mentions/wait` or `GET /api/tenants/hub-assistant/model-auth/config` poll), so `axle-assistant` applies the new model flag (`--model <id>`) and failover order immediately on the next turn with **zero manual VM edits or restarts**.

### 2.4 Unified Hub Pulse Information Architecture (No Fragmentation)

- **Hub Pulse `/models` ("Models & Subscriptions")** is the **single, unified management surface** for every AI subscription across the fleet:
  - Grouped clearly into three sections (or filterable target tabs sharing the same `<ModelAuthView />` table + dialogs):
    1. **Hub Admin Assistant (`hub-assistant`)** — Cursor Agent, Claude Code, OpenAI Codex: Connect / Re-authenticate / Disconnect, live **Primary model** dropdown, **Up / Down + Save failover order**, cooldown countdown, and account email.
    2. **Hub Agents (`hub`)** — Hub Gateway subscriptions + live **Primary model** dropdown + Save.
    3. **Spokes (`<tenant-slug>`)** — Per-tenant subscriptions + live **Primary model** dropdown + Save.
- **Hub Pulse `/assistant` ("Hub Admin Assistant")** removes its duplicate bespoke subscription manager (Panel 3) and instead:
  - Keeps **Panel 1: Embedded Hub Chat (Open WebUI)** and **Panel 2: Responder & Queue Health**.
  - Renders either a **compact read-only summary bar** (showing active primary subscription, active model, failover order, and any active cooldown) with a direct **"Manage subscriptions & failover →"** link to `/models#hub-assistant`, OR embeds the **exact same shared `<ModelAuthView target="hub-assistant" />`** component with zero duplicated state or API logic.
  - Default recommendation: **embed the shared `<ModelAuthView target="hub-assistant" />` inside `/models#hub-assistant` as the canonical management section AND show a compact live status bar + link on `/assistant`** so `/assistant` stays uncluttered for daily chatting while `/models` is the single pane of glass for every subscription across Hub, Spokes, and HAA.

---

## 3. Security & Privacy Invariants

All existing `model-auth v1` and `ADR-018` guarantees remain strict and non-negotiable:
1. **Zero OAuth tokens in Control API, PostgreSQL, or Pulse:** OAuth access/refresh tokens live exclusively inside `/home/axle-runtime` (for `hub-assistant`) or inside the gateway pod (for `hub` and spokes).
2. **Verification URL host allowlist (`MODEL_AUTH_VERIFICATION_HOSTS`):** Control API rejects any progress update whose `verificationUrl` is not `https://` on an allowlisted vendor host (`openai.com`, `chatgpt.com`, `x.ai`, `cursor.com`, `claude.ai`, `anthropic.com`).
3. **Ephemeral secret material purged immediately:** `userCode`, `verificationUrl`, and one-time `authCode` (Claude paste-back) are wiped from storage on consume, terminal state, cancel, or TTL expiry (≤ 180 s for `authCode`, ≤ 1200 s for directive), and **never** written to audit logs, stdout, or browser history.
4. **Role & principal separation:**
   - Only a signed-in **hub-realm `hub-admin` human** (verified session + CSRF) may start/cancel directives, submit a one-time code, save a default model, or save failover order. Viewers see read-only status with no emails and no actions.
   - Only an allowlisted **`service-account` (`axle-responder-*`)** configured in `assistantQueue.queue.callers` may pull `hub-assistant` directives, post progress, consume a one-time code, or `PUT /api/tenants/hub-assistant/model-auth/status`. It can never touch any spoke or `hub` gateway target.
5. **No arbitrary CLI flags or shell injection:** Model IDs validated against strict regex `^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$` and passed only as a single argv element (`--model`, `<id>`) without a shell.

---

## 4. Parallel Implementation Units

This work decomposes into **4 cleanly bounded units** that can be implemented in two waves:

### Wave 1 (Backend & Runtime — Can Run in Parallel After Contract Freeze)

#### Unit 1: Control API + MCP Edge — Unified `model-auth` Pull Target (`hub-assistant`)
- **Scope:** `services/control-api/src/modelauth.js`, `services/control-api/src/directives.js`, `services/control-api/src/app.js`, `services/control-api/src/migrations/`, `services/mcp-axle/src/`, unit tests.
- **Deliverables:**
  - Recognize reserved target `hub-assistant` in `modelauth.js` and `directives.js` with `transport: 'pull'` (skips K8s ConfigMap annotation; stored in existing `directives` table on `model-auth` lane).
  - Add `cursor/cursor-browser-link` and `claude/claude-code-oauth` to `AUTH_CHOICES`, `cursor` and `claude` to `LOGOUT_PROVIDERS`, and `cursor.com`, `claude.ai`, `anthropic.com` to `DEFAULT_VERIFICATION_HOSTS`.
  - Add `awaiting-code` progress stage and single-read ephemeral code exchange:
    - Human route: `POST /api/tenants/hub-assistant/directives/:id/code`
    - Responder pull routes (proxied through `mcp-axle` for `axle-responder-*` service accounts):
      - `GET /api/tenants/hub-assistant/directives/pull`
      - `POST /api/tenants/hub-assistant/directives/:id/progress`
      - `POST /api/tenants/hub-assistant/directives/:id/consume-code`
      - `POST /api/tenants/hub-assistant/directives/:id/complete`
      - `PUT /api/tenants/hub-assistant/model-auth/status`
      - `GET /api/tenants/hub-assistant/model-auth/config`
  - Add `assistant_model_prefs` migration + handlers for `POST /api/tenants/hub-assistant/model-auth/default-model/save` and `PUT /api/tenants/hub-assistant/model-auth/failover`.
  - Full unit test coverage verifying host allowlist rejection, single-read code wipe, principal isolation (responder cannot access spoke slugs; viewers cannot mutate), and audit hygiene (zero codes/emails/tokens in audit events).

#### Unit 2: `axle-assistant` Runtime — Pull `model-auth` Directives, Model Discovery & Dynamic Failover
- **Scope:** `tools/axle-assistant/axle_assistant.py`, `tools/axle-assistant/failover.py`, new `tools/axle-assistant/model_auth_worker.py`, unit tests in `tools/axle-assistant/tests/`.
- **Deliverables:**
  - Background/interleaved pull loop in `axle_assistant.py` that polls `GET /model-auth/directives/pull` (via `mcpBase`), executes:
    - `cursor/cursor-browser-link`: runs `NO_OPEN_BROWSER=1 cursor-agent login`, parses `https://cursor.com/...` URL, reports `browser-link` progress, completes when exit 0.
    - `openai/openai-device-code`: runs `codex login --device-auth`, parses user code + verification URL, reports `device-code` progress, completes when exit 0.
    - `claude/claude-code-oauth`: runs `claude auth login --claudeai` (`BROWSER=echo`), parses `https://claude.ai/...` URL, reports `awaiting-code`, polls `consume-code`, feeds code to stdin, completes when exit 0.
    - `model-auth-logout` / `model-auth-clear-cooldown` / `model-auth-refresh`: runs corresponding CLI logout or clears local cooldown store.
  - Periodic `PUT /model-auth/status` reporting live auth state, cooldowns, available models per signed-in CLI, active default model, and active failover order.
  - Dynamic `GET /model-auth/config` sync: overrides local `harnesses` priority order and injects per-harness `--model <defaultModel>` cleanly (validated against `MODEL_ID_RE`, no shell interpolation).
  - Unit tests using fake CLI subprocess stubs covering all three flows, cancel/timeout cleanup, and dynamic failover reorder + model selection.

### Wave 2 (Hub Pulse UI & Docs — Can Start Once Unit 1 Contract Is Merged)

#### Unit 3: Hub Pulse — Unified `/models` Management & Shared `<ModelAuthView />`
- **Scope:** `services/pulse/lib/model-auth.ts`, `services/pulse/components/model-auth-device-code.tsx`, `services/pulse/components/hub/model-auth-view.tsx`, `services/pulse/app/models/page.tsx`, `services/pulse/app/api/hub/model-auth/...`, `services/pulse/components/hub/assistant-view.tsx`, `services/pulse/lib/hub/assistant-model.ts`, unit tests.
- **Deliverables:**
  - Extend `DeviceCodeStep` / sign-in dialog to handle all three flow modes seamlessly:
    - `device-code` (existing copyable code + link)
    - `browser-link` (clickable sign-in button + waiting spinner for Cursor)
    - `code-paste` (clickable sign-in button + one-time code input + Submit button calling `/api/hub/model-auth/hub-assistant/directives/:id/code` for Claude Code)
  - Render **Hub Admin Assistant (`hub-assistant`)** as the top section on `/models` (`#hub-assistant`) using the shared `ModelAuthView` + `SubscriptionModelPicker` dropdown + persisted **Up / Down + Save failover order** action.
  - Replace the duplicate bespoke Panel 3 in `services/pulse/components/hub/assistant-view.tsx` with a compact live subscription summary card (active primary subscription, model, failover order, cooldowns) linking directly to `/models#hub-assistant` (eliminating `buildFailoverPolicyPreview` and duplicate provider catalog drift).
  - Add Pulse unit/component tests covering all three sign-in dialog modes, failover save, model picker dropdown save, viewer read-only gating, and zero token exposure.

#### Unit 4: Optional Follow-Up — Keycloak Device Code Flow for `axle` MCP & Runbook Updates
- **Scope:** `charts/axle-hub` (enable RFC 8628 Device Authorization Grant on `hub` realm public CLI client if desired), `docs/runbooks/hub-admin-vm.md` (not included in this repository), `docs/runbooks/hub-chat.md`.
- **Deliverables:**
  - Document the unified `/models` workflow as the primary path for connecting Cursor, Claude Code, and Codex subscriptions and configuring failover + primary models.
  - Optional follow-up: expose an **Axle MCP** connection row on `hub-assistant` using Keycloak's built-in OAuth 2.0 Device Authorization Grant so even initial MCP sign-in happens via a single button in Hub Pulse with zero loopback relays.

---

## 5. Verification & Pilot Acceptance Checklist

Before rolling out broadly, verify on a pilot hub:
1. **Unified `/models` view:** Displays **Hub Admin Assistant**, **Hub Agents**, and **Spokes** in one page with consistent status badges, cooldowns, and actions; viewers see read-only status with no emails or action buttons.
2. **Claude Code sign-in from Hub Pulse:** Click **Sign in** on Claude Code under `/models#hub-assistant`, complete `claude.ai` login, paste the one-time code into the Pulse dialog, confirm state transitions to `ok` and `axle-assistant` reports available Claude models — with zero SSH/terminal commands.
3. **OpenAI Codex sign-in from Hub Pulse:** Click **Sign in** on Codex under `/models#hub-assistant`, enter the displayed device code at `openai.com`, confirm state transitions to `ok` and available Codex models populate.
4. **Primary model dropdown + Failover order Save:** Pick a primary model for each connected subscription via the dropdown, reorder failover (`Claude Code` → `Cursor Agent` → `Codex`), click **Save**, and verify a live Hub Chat turn in `/assistant` immediately executes on the newly selected primary harness and model.
5. **Automatic failover drill:** Simulate a quota/429 cooldown on `#1` and verify the next turn fails over automatically to `#2`, while `/models#hub-assistant` and `/assistant` both display the live cooldown countdown.
6. **Zero secret leakage:** Inspect Control API logs, PostgreSQL audit rows, and browser network traces — confirm zero OAuth tokens, refresh tokens, API keys, or retained one-time codes appear anywhere.
