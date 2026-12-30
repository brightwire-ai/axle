# Runbook: Enabling the PageForge Module (Track A)

PageForge Track A provides editable draw.io and Mermaid diagrams hosted in Pulse at `/pageforge`,
backed by immutable revisions in the tenant assets bucket via Control API and served to agents
through the governed hub `mcp-pageforge` server (with offline XML checks proxied to zero-egress
`mcp-drawio`). Track B brand collateral remains decoupled and disabled.

All hostnames, slugs, and project IDs below are placeholders (`<slug>`, `example.com`).

## Prerequisites

- Hub and spoke charts pinned to an Axle release that includes `mcp-pageforge`, `DATA_DOMAINS.pageforge`, and Pulse module gating for `pageforge`.
- `services/render` deployed on the hub for `/v1/drawio` and `/v1/mermaid` rendering.
- Tenant assets bucket (or `pulse.config.docsBucket` fallback) provisioned.
- `drawio-editor` image built and pinned by digest if browser-based visual editing is enabled.

## 1. Hub enablement

In the fleet hub values (`hub/values.yaml` or equivalent):

1. Enable `mcp.servers.drawio` (keeps strict `egress: []` NetworkPolicy).
2. Enable `mcp.servers.pageforge` (egress restricted to `control-api`, `mcp-drawio`, and DNS):
   - Provide `CONTROL_API_TOKEN` via the platform secret reference (`MCP_PAGEFORGE_TOKEN` / `MCP_PAGEFORGE_TOKEN_FILE` on Control API).
   - Ensure `MCP_DRAWIO_URL` points to `http://mcp-drawio.platform.svc.cluster.local:8080/mcp`.
3. Grant the tenant access under `governedGateway.tenants.<slug>.servers`:
   - Add `pageforge` (do not expose raw `drawio` directly to spoke personas; `mcp-pageforge` wraps it).
4. Add `<slug>` to `render.tenants` so Control API can render draw.io and Mermaid previews and on-demand exports for the tenant.

Open a fleet PR, merge, and confirm Argo CD syncs `mcp-drawio`, `mcp-pageforge`, `governed-gateway`, and `control-api` healthy.

## 2. Spoke enablement (chart-only for Track A)

Track A PageForge has no standalone `modules/pageforge/module.yaml` chart (deferred until Track B); enable it directly in the spoke chart values (`spokes/<slug>/values.yaml`):

1. Enable PageForge in **either** form (verified by `charts/axle-spoke/tests/test_drawio_editor.sh` and `services/pulse/lib/__tests__/modules.test.ts`):

   - **Feature flag (simplest chart-only toggle):**

     ```yaml
     pulse:
       config:
         featureFlags:
           pageforge: true
     ```

   - **Or `modules` entry in chart values (list or map form, which populates `PULSE_MODULES` without installing a standalone module chart):**

     ```yaml
     modules:
       - name: pageforge
         enabled: true
     ```

   Pulse enables `/pageforge` whenever `pageforge` is in `PULSE_MODULES` **or** `FEATURE_PAGEFORGE=true` (`pulse.config.featureFlags.pageforge: true`).

2. *(Optional, for in-browser draw.io editing)* Enable `drawioEditor` in `spokes/<slug>/values.yaml` on a separate, cookie-free origin:

   ```yaml
   images:
     drawioEditor: registry.example.com/axle/drawio-editor@sha256:<digest>
   drawioEditor:
     enabled: true
     hostname: <slug>-drawio.example.com
     frameAncestors: https://<slug>-pulse.example.com
   ```

   When `pulse.config.drawioEditorUrl` is empty, the spoke chart automatically derives `PULSE_DRAWIO_EDITOR_URL: "https://<slug>-drawio.example.com"`. Setting `pulse.config.drawioEditorUrl` explicitly overrides the derived value. `PULSE_DRAWIO_EDITOR_URL` is never emitted as a Pulse nav link-out.

3. Ensure `sidecar.mcpJwt.enabled: true` and `gateway.mcpPersonaClients.servers` includes `pageforge` (or `mcp.servers` exposes `pageforge` through `governed-gateway`).
4. Merge the fleet PR and verify:
   - `https://<slug>-pulse.example.com/pageforge` loads for signed-in tenant users (404 when disabled).
   - `https://<slug>-drawio.example.com/healthz` returns `200` (when `drawioEditor.enabled: true`).
   - Gateway `ENVIRONMENT.md` includes `- PageForge: https://<slug>-pulse.example.com/pageforge`.

## 3. Specialist commissioning and verification

1. From the spoke's `main` seat, commission the `pageforge` specialist from `templates/pageforge/` (v2.0.0, `exclusiveDomains: ["pageforge"]`, `defaultDataAccess: ["workspace", "pageforge"]`; `gdrive` and `sharepoint` are explicit opt-in only).
2. Confirm the specialist passes its verify turn by calling `pageforge_list_folders`.
3. Run a quick smoke check:
   - **UC1 (create):** Ask `main` to create a small editable diagram; verify it delegates to `pageforge` and returns a clickable `https://<slug>-pulse.example.com/pageforge/diagrams/<id>` link.
   - **UC2 (edit round-trip):** Edit the diagram in Pulse, copy the link back into chat, ask for a label or color update, and confirm a new revision is saved at the same canonical URL without discarding layout changes.
   - **Exclusivity (negative):** Verify a direct write attempt from a non-owner spoke seat fails closed with HTTP `403` directing the caller to `delegate_to_specialist(specialist="pageforge", ...)`.
   - **Export handoff:** Verify downstream seats can fetch rendered PNG/SVG bytes into `diagrams/pageforge-<id>-<rev>.<ext>` via `pageforge_fetch_image` (<= 2 MiB) without placing base64 in model context.

## Rollback

1. Set `pulse.config.featureFlags.pageforge: false` (and remove any `pageforge` entry from `modules` in spoke values so `PULSE_MODULES` omits it) and set `drawioEditor.enabled: false` in `spokes/<slug>/values.yaml`.
2. Remove `pageforge` from `governedGateway.tenants.<slug>.servers` and, if no other spoke uses it, disable `mcp.servers.pageforge` in hub values.
3. Revert any fleet pin changes and let Argo CD reconcile.

Pulse returns `404` for `/pageforge` once disabled. Immutable revisions stored in the tenant assets bucket remain intact for future re-enablement or audit.
