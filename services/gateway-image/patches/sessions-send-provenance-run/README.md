# sessions-send-provenance-run

**What it does.** A `sessions_send` delivery's `inputProvenance` gains `runId`: the id of the run that called the tool. The tool factory passes `options.runId` to `createSessionsSendTool` as `requesterTurnRunId`. The primary delivery's provenance writes it as `runId`. That run id is a random UUID the host assigns, and the model never sees it as text it could repeat.

**Why.** The runtime specialist per-turn identity passthrough (axle PRD website-module P10, decision D12) lets a specialist read files as the person whose turn sent it work. The `litellm-end-user` plugin pins that person to main's run, then has to know that a specialist run was caused by that exact send. Without a host-set link, the plugin has no way to tell:
- OpenClaw 2026.9.5 gives the delivery `inputProvenance` `{kind: inter_session, sourceTool: sessions_send, sourceSessionKey}`.
- For a DM requester it rewrites `sourceSessionKey` to the shared `agent:<id>:main`.
- Prompt text, including any token, can be copied by a model.
- Queued context, reply steps and announce steps share the same provenance shape.

**Scope.**
- Additive and inert unless a plugin reads it.
- `runId` is already a field of the closed gateway `InputProvenanceSchema` and of `normalizeInputProvenance`, so no schema change.
- Only the primary delivery carries it. The detached reply/announce steps (`runAgentStep`) build their own provenance without it.
- Cron's `internal_system` provenance already uses `runId` for its own meaning. The plugin matches only `kind: inter_session` with `sourceTool: sessions_send`.

**Anchors (openclaw 2026.9.5).**
- `openclaw-tools-*.mjs`: the line `\t\t\tcreateSessionsSendTool({`. `async-session-reply` adds `callGateway` inside the same call and is applied first, so the anchor is only the opening line.
- `sessions-spawn-tool-*.mjs`: the `inputProvenance` object of `createSessionsSendTool`, with `sourceTool: "sessions_send"`.

**Tests.** `provenance-run.test.mjs` runs on a dist tree after `apply.sh` (CI: the gateway image patches job). It checks:
- the injected lines appear once, in the right functions;
- the reply-step provenance has no `runId`;
- the schema and the normaliser keep `runId`.

The plugin side is tested in `plugins/litellm-end-user/test/specialist-passthrough.test.js`.
