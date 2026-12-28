# Runner cancel and watchdog: follow-ups outside this repository

Status: note. This is not a build plan and it does not change fleet or pack configuration.

The axle change cancels a runner from a hub token, stops the fast path from treating a queued or running coding-agent comment as a finished report, posts one plain card note when a runner is still queued or running with no pull request, and posts a timeout, failure, or path-policy rejection to the card as soon as it happens. It also refuses a card's OWNS globs when they cannot fit inside the runner path policy, before a row or a Job exists.

## Path allowlist (your-org-fleet)

An llm task does not check the diff against the path policy until the runner job has edited the checkout. The Control API now compares the card's OWNS globs with those policy paths first. A card that owns `services/control-api/openapi.yaml` under a policy of `docs/**` is refused with 403 and no Job.

An empty OWNS list means "the policy paths, with no further narrowing." That brief is still dispatched. If the coder then edits a file outside the policy, the runner rejects the diff after the job, and that rejection is posted to the card.

Letting a card own `services/control-api/openapi.yaml` means widening `runners.repoPolicies` in your-org-fleet hub values. That is not this change. `services/control-api/**` stays merge class b.

## Mattermost project thread (your-org-fleet or agent-packs)

The silence note and the failure note are written on the Planka card. When hub chat is enabled, the same fact is also posted to the one Mattermost channel the Control API is configured with. A runner row has no project-channel id and no thread id, so the note cannot be aimed at a channel such as `#akaunting-books`.

Binding a card to that thread belongs in fleet configuration or in the agent pack that dispatches the card.
