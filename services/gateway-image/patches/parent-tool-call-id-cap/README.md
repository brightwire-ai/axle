# parent-tool-call-id-cap

## Why

In `openclaw@2026.10.35`, deferred tools (`control_api_request`, `sessions_send`,
Planka/MCP tools, etc.) invoked through `ToolSearchRuntime` (`dispatch_action` or
Code Mode) persist a durable `openclaw.nested-tool.v1` transcript record via
`createNestedToolActivity` (`dist/nested-tool-activity-*.mjs`). That record's
Zod schema enforces `correlationId = string().min(1).max(1024)` on
`details.parentToolCallId`.

When a model or provider assigns an outer `toolCallId` longer than 1024
characters (for example provider state/signatures encoded in `toolCallId` on a
persistent session), `createNestedToolActivity` throws:

```
ZodError: Too big: expected string to have <=1024 characters (details.parentToolCallId)
```

That rejects every deferred tool call while direct tools (such as
`session_status`) keep working. Furthermore, `ToolSearchRuntime.executeEntry`
interpolates up to 120 raw characters of `parentToolCallId` into the derived
child `toolCallId`, which is logged and persisted—risking leaking raw oversized
ID content if it carries call content.

## What the patch changes

1. Installs `dist/axle-parent-tool-call-id.mjs`, exporting
   `boundParentToolCallId(value)`:
   - Strings with `length <= 1024`, empty strings, `undefined`, and non-strings
     are returned untouched (preserving exact upstream correlation and
     fail-closed Zod validation).
   - Strings with `length > 1024` are replaced deterministically by
     `parent-sha256:<64-hex-sha256>` (78 characters, well under 1024, zero raw
     characters persisted or logged).
2. `dist/nested-tool-activity-*.mjs`: normalizes `details.parentToolCallId`
   through `boundParentToolCallId` inside `createNestedToolActivity` before
   `getActivitySchema().parse(...)`, keeping `correlationId` (`min(1).max(1024)`)
   strict.
3. `dist/tool-search-*.mjs`: computes `boundedParentToolCallId` once in
   `executeEntry` and uses it both when building the derived child `toolCallId`
   and when passing `parentToolCallId` to `executeTool` (while leaving internal
   in-memory control maps keyed on `options?.parentToolCallId` to match
   `clearControlInvocation`).
4. `dist/agent-activity-presentation-*.mjs`: normalizes `callId` and
   `parentToolCallId` via `boundParentToolCallId` in `groupToolCalls` lookups so
   outer wrapper cards with oversized `callId` still correlate with their bounded
   nested child records.

## Assessment for `openclaw@2026.10.35`

- Anchors verified against `openclaw@2026.10.35` (`nested-tool-activity-*.mjs`,
  `tool-search-*.mjs`, and `agent-activity-presentation-*.mjs`).
- Commutes cleanly with `gated-tool-output-schema` on `tool-search-*.mjs`.
- Never logs or persists any raw substring of an oversized `parentToolCallId`.
- Drop this patch if a future upstream OpenClaw version bounds oversized
  `parentToolCallId` values safely before `createNestedToolActivity` and child
  `toolCallId` derivation.
