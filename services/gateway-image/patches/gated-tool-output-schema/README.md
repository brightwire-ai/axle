# gated-tool-output-schema

## Why

In `openclaw@2026.10.35`, tools gated by `gateAgentToolExecution(tool, message)`
(including `automations` on non-owner turns without an automation grant,
completion turns without requester authority, retained prompt-prefix tools, and
`toolExecutionAllow` restrictions) keep their declared `outputSchema` while
replacing `execute` with `textResult(message, { gated: true })`.

Unlike `buildBlockedToolResult` in `agent-tools.before-tool-call-*.mjs`,
`gateAgentToolExecution` does not register its return value as a pre-execution
blocked tool result. When invoked through `ToolSearchRuntime` (`dispatch_action`
or Code Mode), `acceptResultBeforeProjection` and
`assertCatalogOutputMatchesSchema` therefore validate `{ gated: true }` against
the tool's declared `outputSchema` (e.g., `CronToolOutputSchema` for
`automations` `list` and `add`), swallowing the real authority refusal and
throwing a misleading `outputSchema` mismatch error that also claims side
effects may already have occurred.

## What the patch changes

1. Installs `dist/axle-gated-tool-result.mjs`, which maintains a private
   `WeakMap` of results created by `gateAgentToolExecution` (keyed on both the
   result object and its freshly allocated `details` object so shallow clones
   such as `appendToolLoopWarning` stay recognized while raw `{ gated: true }`
   payloads from untrusted tools cannot spoof a block).
2. `dist/agent-tool-availability-*.mjs`: wraps the `textResult(message, { gated: true })`
   return value inside `gateAgentToolExecution` with `markGatedToolResult(..., message)`.
   The returned `content` and `details` shape is unchanged for direct callers.
3. `dist/tool-search-*.mjs`: updates `assertCatalogOutputMatchesSchema` and
   `acceptResultBeforeProjection` to recognize `isGatedToolResult(...)` alongside
   `isPreExecutionBlockedToolResult(...)` and surface the real gating message as
   `Tool "<id>" was blocked before execution: <message>`.

## Assessment for `openclaw@2026.10.35`

- Anchors verified against `openclaw@2026.10.35` (`agent-tool-availability-*.mjs`
  and `tool-search-*.mjs`).
- Access control is unchanged: gated tools remain fail-closed and never invoke
  their underlying `execute` handler.
- Drop this patch if a future upstream OpenClaw version registers
  `gateAgentToolExecution` results with `preExecutionBlockedToolResults`
  directly.
