---
name: spoke-acceptance
description: "Hand a spoke check to the hub agent and record the evidence. Use when a fix, feature, or runtime specialist has reached a spoke and its card is about to go to Done, or the hub admin asks whether something works on a spoke. Do not accept model prose or a zero-tool-call turn as evidence, do not ask a person to mention the seat, and do not use this for gateway health (spoke-diagnostics)."
---

# Spoke acceptance

The hub agent owns the check. You record the evidence it brings back. Load this skill with `docs_read`, repo `platform`, path `docs/skills/hub-admin/spoke-acceptance/SKILL.md`. The hub agent loads [spoke verification](../../hub-agent/spoke-verification/SKILL.md) (and `specialist-verification` from the hub or hub-customer pack for runtime specialist seats). Depth: [hub-to-spoke conversation](../../../runbooks/hub-spoke-conversation.md).
The hub agents run the same check with the pack skill `spoke-acceptance-test`; ask Hub Ops (`@hub-ops`) on the card when the
hub team should run it instead.

Canary spoke first (ADR-007). A customer spoke only after the canary passes. The verification message stays short and free of customer data.

## Choose the right verification path

- **Hub-owned verification (`surface: "hub"`):** Use `POST /api/tenants/<slug>/verify-turns` with `surface: "hub"` (`channel` optional, defaults to `"hub"`) when the check does not require an existing Teams or Mattermost channel session — including verifying a seat's own policy tools or delegating to a runtime specialist from `main`. The sidecar runs one turn on a fresh hub-owned session (`agent:<persona>:verify:<id>`) with no external delivery context (`deliver: false`), so `specialist-router` takes the in-process fallback cleanly without posting to Teams or Mattermost.
- **External channel verification (`surface: "mattermost"` or `"msteams"`):** Use only when the check specifically proves an existing external channel session's tool policy. Do not substitute `surface: "hub"` to claim a Teams or Mattermost channel session was verified.
- **Hub conversation (`hub_conversation` mode `turn` / `POST /api/conversations`):** Issues `run-turn` (rule `CONVERSATION`), which returns `toolCalls` in the directive result. It does **not** prove channel-only tools such as `sessions_send` on an external channel session, because the sidecar strips peer tools on conversation turns. Use it for `specialist-verification` only when grading against real `toolCalls`, router audit, and governed gateway audit — never from model prose alone.
- **Do not use as evidence:** Mode `chat` posts on the spoke Mattermost channel. A person mentioning the seat is not a check. Model prose without real tool calls is never a pass. Do not mark the card Done from any of those.

## Steps

1. Name the check on the card: slug, persona, surface (`hub`, `mattermost`, or `msteams`), channel (required for `mattermost`/`msteams`, optional for `hub`), `expectTool`, and the test message. For a runtime specialist seat, also name the target specialist and follow `specialist-verification`. Wake Carlos (`main`) or a board-owner seat with that body. The seat calls `POST /api/tenants/<slug>/verify-turns` itself. `onBehalfOf` is the person's display name, the same stamp as a spoke turn (`Casey`, not an email). You do not post the test in Mattermost or Teams.
2. Read the directive the seat reports. `tenants_audit` with `params.slug` and `query.q` set to the directive id. `directive.done` `data.result` has `passed`, `expectToolPresent`, `expectToolCalled`, `expectToolReply`, `toolPolicySource`, `channelPostAttempted`, `sessionKey`, and `toolCalls`.
3. `tenants_requests` with `params.slug`: no new support request from the turn, other than a missing-capability ticket the seat filed on purpose.

Pass only when:

- `toolPolicySource` matches the surface requested (`hub-session` for `surface: "hub"`, `channel-session` for `mattermost` or `msteams`)
- `toolCalls` is non-empty (zero tool calls is a **fail**, never a pass)
- `toolDiscoveryPassed` is true, `expectToolDenied` is false, `expectToolCalled` is true, `expectToolSucceeded` is true (`expectToolOutcome: "ok"`), `operationalPassed` is true, and either `expectToolPresent` is true or — on a fresh `hub-session` turn — `inventoryStatus` is `"incomplete"` (`inventoryIncomplete: true`) (when `expectTool` is set); failed, rejected, pending, or ambiguous tool results fail closed even when the tool is present and called
- when optional `expectTarget` / `expectReply` are set (requiring `expectTool`), `expectTargetMatched` and `expectReplyMatched` are true on the same successful result; `expectReply` is never echoed into receipts or audit, and receipts strip message content and session identifiers
- `channelPostAttempted` is false
- `passed` is true
- a check that names a reply string has that string in `expectToolReply` (a missing reply string is inconclusive, not done)

Do not retry a write or side-effecting verification turn once `expectToolCalled` is true and `expectToolSucceeded` is true — inspect execution evidence or read back the result instead of duplicating the write.

For runtime specialist checks, also require router audit `ok` and the specialist's real calls in the governed gateway audit (see `specialist-verification`).

When `surface: "hub"` is allowed for the check, a missing external channel session is **not** a blocker — re-run with `surface: "hub"`. File a hub ticket only for a real missing capability (`inventoryStatus: "denied"` or `"missing"`, missing router/tool, or a missing channel session on a check that explicitly requires that external channel session) — not for `inventoryStatus: "incomplete"` after a succeeded call. To report custom plugin tools in `tools.effective` in both pre-turn and post-turn checks, opt in to `AXLE_EFFECTIVE_TOOLS_FULL_REGISTRY=1` via `gateway.extraEnv` (`services/gateway-image/patches/effective-tools-full-registry/README.md`). Do not name a person to finish the check.

One check at a time. At most three verification turns per card per spoke.

## Record

On the Planka card (`planka_create_comment`):

```
## SPOKE CHECK <pass|fail|inconclusive> — <slug>/<persona>, <date>
directive <id> · surface <hub|mattermost|msteams>/<channel> · tool <expectTool>
toolPolicySource: <hub-session|channel-session>
toolCalls: <count> (<names>) · discovery: <toolDiscoveryPassed> · operational: <operationalPassed> · outcome: <expectToolOutcome> · present: <expectToolPresent> · denied: <expectToolDenied> · called: <expectToolCalled> · succeeded: <expectToolSucceeded> · inventory: <inventoryStatus> · message tool: <channelPostAttempted>
reply: <expectToolReply>
```

When the seat filed a hub ticket, add `hub request <id> — missing <capability>`.
