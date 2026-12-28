# Spoke skills

Spoke skills are recipes for a spoke user, a spoke admin, and a spoke agent. They live in this repository, ship with the platform, and are not workstation-local skills.

A spoke user's local assistant loads them with Axle MCP `docs_read` once that session exists. Until then a hub admin can read them on the hub `docs_read` route. A tenant-bound human is refused on the hub route (`docs/skills/hub-admin/README.md`). The spoke catalog, when it ships, allows `docs/skills/spoke/**` and refuses the hub-admin tree.

The server is the authority. A skill does not grant a tool.

| Skill | Who | `docs_read` path |
|---|---|---|
| [Client setup](client-setup/SKILL.md) | The person's local assistant | `docs/skills/spoke/client-setup/SKILL.md` |
| [Request outcomes](request-outcomes/SKILL.md) | A spoke agent reading a Control API request | `docs/skills/spoke/request-outcomes/SKILL.md` |
| [Artifact handoff](artifact-handoff/SKILL.md) | A spoke persona handing a file it produced to Teams, SharePoint, Word or PowerPoint | `docs/skills/spoke/artifact-handoff/SKILL.md` |
| [Outlook](outlook/SKILL.md) | Reading Outlook mail attachments and transferring attachments directly to SharePoint | `docs/skills/spoke/outlook/SKILL.md` |
| [SerpApi search](serpapi/SKILL.md) | Read-only SerpApi search for opted-in spokes (`serpapi_status` check, tool selection, citations, secret hygiene) | `docs/skills/spoke/serpapi/SKILL.md` |

Product rules for the local assistant: [spoke-user assistant PRD](../../prd/spoke-user-assistant-prd.md).

## Troubleshoot, then escalate

The default spoke persona charter (`AGENTS.md` in the `spoke-base` pack, `agent-packs`) is not in this repository. Until that charter includes the section, a spoke agent follows [agent escalation](../../guides/agent-escalation.md). Each step requires that the previous one was actually tried:

1. The sub-agent troubleshoots itself first, with two or three distinct attempts (a different approach, the inputs and permissions, the tool error and the runbook), before saying it cannot.
2. It asks the spoke main agent with what it tried, the exact error, and what it needs. The main agent fixes configuration, permissions, or the tool, or escalates.
3. The main agent files a hub ticket (a card on the hub's Hub tickets board: symptom, repro, attempts, impact, urgency, `from:<spoke>`). The hub reports on the card. The card closing is the signal.
4. A GitHub issue is a hub step, only for a reproducible product bug, a missing capability, a security or policy gap, or a feature that needs a maintainer code change. A spoke agent does not open one.
