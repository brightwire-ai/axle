# Mattermost requireMention default (2026-09-23)

**Status:** chart PR · **Request:** Casey, hub #openclaw-admin · **Owner:** Carlos — Hub Admin

## Sources

- your-org/fleet-repo#302 (path unlock)
- brightwire-ai/axle:charts/axle-spoke/values.yaml (default true)
- brightwire-ai/axle:charts/axle-spoke/templates/configmaps.yaml (hard-default)
- brightwire-ai/axle:charts/axle-spoke/tests/test_channels.sh
- brightwire-ai/axle:tools/migrate/convert-overlay.py
- your-org/fleet-repo:hub/agents-values.yaml
- OpenClaw channels/mattermost.md (chatmode oncall)

## Intent

Every Mattermost-enabled gateway **requires mention by default**. Ambient listening is explicit `requireMention: false` only.

## Already true before this PR

| Surface | State |
|---|---|
| Chart values default | true |
| Hub agents accounts | true |
| Tenant MM packs checked | true |
| OpenClaw chatmode | oncall |

## This PR

1. Template hard-defaults `requireMention` to true when values omit the key; explicit false wins.
2. Chart test covers default true and explicit false.
3. convert-overlay seeds true on Mattermost accounts that omitted the key.

## Verify after merge + chart publish + pin

- helm template mattermost on → openclaw-base `requireMention: true`
- hub agents unchanged

## Out of scope

- Teams ambient product choices (tenant-a / tenant-c)
- OpenClaw upstream plugin default
