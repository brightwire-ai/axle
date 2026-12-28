---
name: client-skill-authoring
description: >-
  How skills work on an Axle spoke: pack skills are signed and read-only, tenant skills
  live in the writable tenant-skills directory, and promotion into a pack is a Control API
  skill-promotion request. Use when creating a skill, editing SKILL.md, wondering why a
  skill edit vanished, writing skill frontmatter, or proposing a fleet-wide skill change.
  Do NOT use for one-off tasks with no reuse or for installing public skill packs.
metadata:
  owner: axle-platform
  version: 1.0.0
  verification: fixtures/client-skill-authoring.eval.yaml
  origin: "seed shared tier; triage REWRITE (seed image and skills/auto model replaced by signed packs + tenant-skills + Control API promotion)"
---

# Skill authoring and governance (spoke agents)

## Two kinds of skills

1. **Pack skills**: shipped in the signed agent pack, mounted read-only at
   `/axle/skills/<name>`. Verified at boot (hash and signature); a modified pack skill
   would stop the gateway from starting, so you cannot and must not edit them. Examples:
   `mattermost-comms`, `board-conventions`, `critical-review`.
2. **Tenant skills**: yours, in the writable tenant skills directory
   (`~/.openclaw/tenant-skills/<name>/`). They survive restarts and pack upgrades and are
   loaded next to the pack skills.

## Golden rules

- Never try to edit a pack skill; the filesystem is read-only and the pack is verified.
  Propose the change instead (below).
- Tenant skills may not embed credentials, hostnames of other tenants, or instructions
  that assume a shell or cluster and cloud CLIs: none of those exist here
  and a skill that pretends otherwise misleads the next agent that loads it.
- One skill per distinct workflow; keep bodies concrete (tool names, procedure, checks).

## Creating a tenant skill

Write `~/.openclaw/tenant-skills/<name>/SKILL.md` with the file tool:

```markdown
---
name: <name>                       # must equal the directory name
description: "WHAT it does. Use when <trigger phrases>. Do NOT use for <out of scope>."
metadata:
  owner: <your persona id>
  version: 0.1.0
  verification: none               # or a fixture path once promoted
---

# <Title>

## When to use
## Procedure
## Verification
## Pitfalls
```

Frontmatter: `name` and `description` are what the gateway reads (description = WHAT +
WHEN, with a negative scope). Extra keys go under `metadata`. Then confirm the gateway
lists it (`skills` listing on your next turn, or ask the tenant admin to check
`openclaw skills list --agent <id>`).

## Proposing a change to a pack skill, or promoting a tenant skill

Open a Control API request with `kind: skill-promotion`:

- `summary`: skill name and the one-line change or "promote tenant skill <name>"
- `payload`: `{ skill: <name>, change: <what is wrong and the corrected text>, evidence: <what you observed>, draft: <full SKILL.md when proposing a new pack skill> }`

What "done" looks like: the pack maintainers open a PR on the packs repository, CI lints
and evals the skill, a new signed pack version is published and the fleet pins it to
this spoke. Until then the old text stays live; do not work around it locally beyond
a tenant-skill note that references the open request.

For a plain bug in a pack skill (wrong command, stale claim), `report-skill-bug` is the
shorter path.

## Quick decision guide

| Need | Do |
|---|---|
| Persistent tweak for this tenant only | Tenant skill |
| Fix or improvement to a pack skill | `report-skill-bug` or `skill-promotion` request |
| Something every spoke should have | `skill-promotion` request with a full draft |
| One-off task, no reuse | Just do the task |

## Verification

- [ ] New skill is under `tenant-skills/`, not attempted under `/axle/skills`
- [ ] Frontmatter has `name`, `description`, `metadata.owner`
- [ ] No credentials, other-tenant hostnames or shell/cluster instructions in the body
- [ ] Pack changes were requested, not applied locally
