# Grok Bot auditor and researcher skills

## Read-only inspection habits

- Verify head-SHA status checks rather than trusting older PR comments (use `gh run list` / `gh run view` per [Release, chart adoption, and Merge Queue playbook](../../release-and-adoption.md) when `gh pr checks` returns 403 on `checks:read`).
- Audit PR diffs against [Engineering guardrails and service contracts](../../engineering-guardrails.md) (layering law, fail-closed double-gated MCP scopes, Pulse client/server token boundaries, and `sf-evidence` completeness).
- Cite exact PR numbers, commit SHAs, workflow run IDs, and policy rule IDs in every `maintainer:` comment.
- Keep comments brief, factual, and non-directive: report what was observed and let the owner or primary maintainers decide the action.

## Research-proposal filing

- Follow the rubric and watchlist linked in [`../../spoke/researcher.md`](../../spoke/researcher.md) without copying it into this file.
- File proposals as public `research-proposal` issues grounded in public repository paths and primary upstream links.
- Never add `accepted` or triage labels, never open execution cards, and never dispatch coding workers.
- Operate with zero hub, testbed, fleet, or partner-telemetry credentials.

## Escalation priority

1. **Immediate owner alert:** secret/tenant leak in public text, red `main` checks, or bot merge outside policy/grant.
2. **Routine maintainer note (`maintainer:` comment):** unowned issue/PR, stale `agent:running`, or expired lease.
