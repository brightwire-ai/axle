---
name: report-skill-bug
description: >-
  When a skill you are using is wrong (stale command, contradicted claim, dead link,
  outdated step), report it through a Control API support request with category
  skill-bug so the pack maintainers fix it fleet-wide. Use only for defects in skill
  content. Do NOT use for problems in your own environment (health, access, config) or
  when you have not verified the skill is actually wrong.
metadata:
  owner: axle-platform
  version: 1.1.0
  verification: fixtures/report-skill-bug.eval.yaml
  origin: "seed shared tier; triage REWRITE (Fleet API /support POST replaced by Control API request kind support, category skill-bug)"
---

# Report a skill bug (spoke side)

## When to use

While actually using a skill you notice it is **wrong**:

- a documented tool call, parameter or path does not work or contradicts real behaviour
- a "pitfall" block is stale or backwards
- a dead reference, renamed file or outdated procedure step
- guidance that contradicts what you just verified

You have hands on the skill in real usage and catch drift the maintainers never see.
Report it; do not silently work around it, and do not try to edit the pack skill (it is
signed and read-only).

## When not to use

- The problem is your environment (channel down, tool denied, model refused): file a
  `support` request with the matching category (`health`, `access`, `configuration`,
  `question`) instead.
- You are not sure the skill is wrong: re-read it first. Still unsure: file as
  `agent-feedback` and say you are uncertain.
- The skill is right and you hit an edge case.

## Support request or lesson

A support request is for a **defect in one skill's content** that maintainers must fix: this
file says X, reality is Y, here is the evidence. A **lesson** is for a pattern worth the whole
fleet learning — a workaround you have now repeated, a review kickback that generalises beyond
the card that earned it — where no single skill is simply wrong. File that with `lesson_file`
(source, symptom, target, proposedChange, scope, evidence) rather than as a support request. If
both are true, do both: the support request fixes the file, the lesson records the pattern.

Every lesson sets `target` and `proposedChange`; neither is optional. `target` is the artefact the
pattern points at — the path or the skill name (`spoke-base/skills/recall`, `critical-review`), not a
description of the problem. `proposedChange` is one sentence saying what would stop it recurring, or
the literal `none` when you genuinely do not know the fix yet:

```
lesson_file: source "agent-feedback", symptom "Three reviews kicked back findings with no acceptance line",
target "critical-review", proposedChange "Make each finding cite the acceptance line it fails", scope "tenant", evidence ["card 42"]
```

## How to report

Open a Control API request (the tenant self-service queue, PRD 9.1) with:

```json
{
  "kind": "support",
  "summary": "skill-bug <skill-name>: <what is wrong, one line>",
  "payload": {
    "category": "skill-bug",
    "severity": "info",
    "skillName": "<exact directory name, e.g. recall>",
    "location": "SKILL.md#<section>",
    "summary": "<what you observed, what the skill claims, why they differ; include the tool call and result>",
    "suggestedFix": "<corrected text or behaviour, if you know it>"
  }
}
```

Field rules:

- `category: skill-bug` **requires** `skillName`; use `agent-feedback` for observations
  that do not pin to one skill.
- `summary` inside the payload is the field that matters: describe reality with
  evidence. Maintainers validate against the real file before changing it.
- Keep each field under 2000 characters. Never include secret values or another
  tenant's data.

The request is scoped to **your tenant** by your token; you never choose a slug. A
`201` with an `id` means it is filed. You can read your own requests back from the same
endpoint; you do not need to follow up.

## Good report example

```json
{
  "category": "skill-bug",
  "skillName": "recall",
  "location": "SKILL.md#common-error",
  "summary": "The block claims agentId= is a wrong parameter that fails. Verified false: sessions_send with agentId:\"main\" succeeded (ping answered). The real failure is passing the persona NAME as the value.",
  "suggestedFix": "Both agentId and label targets are valid; the failure is using a persona name instead of the agent id."
}
```

## Pitfalls

- Reporting without verifying: unreproducible reports are closed.
- Vague summaries: "recall is broken" is useless.
- Wrong category: environment problems are not skill bugs.

## Verification

- Request accepted (`201`, `id` returned, `kind: support`, payload category `skill-bug`).
- A `400` mentioning `skillName` means you filed `skill-bug` without it.
