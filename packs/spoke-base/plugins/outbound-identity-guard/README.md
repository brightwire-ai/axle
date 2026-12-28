# outbound-identity-guard

Fail-closed multi-account outbound identity for OpenClaw's `message` tool.

## Problem

Core `message` tool resolves:

```
accountId = params.accountId ?? agentAccountId
// empty agentAccountId → channels.<ch>.defaultAccount / accounts.default
```

Unbound agents (or bound agents without an injected `accountId`) can post as the
gateway default bot (e.g. antonio-admin / Carlos hub admin on Mattermost).

## Behavior

`before_tool_call` priority **85**:

| Case | Result |
|------|--------|
| tool ≠ `message` | pass |
| action not outbound (`read`, …) | pass |
| channel not in enforce list | pass |
| agent has no bound account for channel | **block** |
| bound, `accountId` omitted | **rewrite** `params.accountId` to bound id |
| `accountId` set but not this agent's / missing / disabled | **block** |

Block reason shape:

```
no channel account for agent <id>; bind account or use sessions_send
```

## Binding resolution

Union of:

1. `bindings[]` route entries (`match.channel` + `match.accountId` → `agentId`)
2. `channels.<ch>.accounts.<agentId>` key convention
3. account object fields: `agentId` / `boundAgentId` / `ownerAgentId` / `agents[]`

Config load: `~/.openclaw/openclaw.json` plus optional sidecars
`accounts.local.json5`, `accounts.local.json`, `openclaw.accounts.json`.

## Enable

### Seed / spokes

Plugin is shipped under `plugins/outbound-identity-guard` and copied to
`$OPENCLAW_HOME/workspace/plugins/` by `seed.sh` on pod start.

Add to gateway config (merge fragment or manual):

```json5
{
  plugins: {
    load: {
      paths: [
        // ...existing...
        "~/.openclaw/workspace/plugins/outbound-identity-guard",
      ],
    },
    entries: {
      "outbound-identity-guard": {
        enabled: true,
        config: {
          enabled: true,
          channels: ["mattermost"],
          strictAccountOwnership: true,
          allowDefaultAgentPassthrough: false,
        },
      },
    },
  },
}
```

Restart gateway after enabling.

### Hub (immediate)

Copy plugin into the hub load path already used by other seed plugins:

```bash
rsync -a --delete \
  ~/openclaw-seed/plugins/outbound-identity-guard/ \
  ~/.openclaw/workspace/plugins/outbound-identity-guard/
```

Then patch `~/.openclaw/openclaw.json`:

- append path to `plugins.load.paths`
- set `plugins.entries.outbound-identity-guard.enabled=true` (+ config)

Gateway restart required for hook attach.

## Tests

```bash
cd plugins/outbound-identity-guard && npm test
# or: node --test test/*.test.js
```

## Safety

- Fail-closed on handler errors
- No tokens / secrets logged
- Does not re-bind agents or weaken egress
- Does not post to Mattermost
