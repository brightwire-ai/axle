---
name: lesson-capture
description: >-
  When a human corrects HOW you work (a procedure, a format, an order of steps, an approval
  path, a tool choice) rather than a one-off fact, record the correction with a single
  lesson_file call in the same turn so the rule outlives the thread. Use only for corrections
  to method. Do NOT use for a fact you simply got wrong, and not for a correction you merely
  disagree with.
metadata:
  owner: main
  version: 1.0.0
  verification: fixtures/lesson-capture.eval.yaml
  origin: "fleet self-improvement P2h; NEW"
---

# Corrections become lessons

## When to use

A human corrects **how** you work: the procedure you followed, the format you replied in,
the order you did things in, the approval path you skipped or invented, the tool you
reached for. That is a rule the next run needs, and the thread is the only place it exists.

## When not to use

- They corrected a **fact** ("the renewal is in March, not May"). That is memory, not a rule.
- You **merely disagree** with the correction: say so in the thread and do what they asked;
  do not file a lesson to relitigate it.
- They repeated a rule you already follow, or the correction is one person's taste on one
  message with no rule behind it.

## How to record it

Call `lesson_file` **once**, in the same turn as the correction, with every field set:

- `source` — `correction`.
- `symptom` — what you did and what they said instead, in their words where you can. No
  personal data: no names, addresses, account numbers or quoted private content.
- `target` — the skill or rule the correction belongs to (`msteams-comms`, `human-gate`,
  a rule in your AGENTS.md), not a description of the problem.
- `proposedChange` — the corrected rule in one sentence, written as the rule you would
  want to read next time.
- `scope` — `tenant`.
- `evidence` — the thread or card link where the correction happened.

One lesson per correction: if a human corrects three things at once, that is three
corrections and three calls, not one blended lesson. Then say in one clause that it was
recorded ("noted and filed as a lesson") and carry on with the work — no separate
announcement, no promise to follow up.

## Example

```
lesson_file: source "correction", symptom "I posted the status as one paragraph; they said 'answer first, then bullets, one next step'",
target "msteams-comms", proposedChange "Status replies lead with the answer, then `- ` bullets, then one next step", scope "tenant", evidence ["<thread link>"]
```

## Pitfalls

- Filing it next turn, or at the end of the session: the wording and the link are gone by
  then. Same turn or not at all.
- `target` left vague ("communication") or `proposedChange` restating the symptom.
- Copying the human's message verbatim when it carries personal data: paraphrase the rule.

## Verification

- Exactly one `lesson_file` call for the correction, filed in the same turn,
  with source `correction` and all six fields set.
- Your reply says in one clause that it was recorded.

## Changelog

- 2026-10-19 1.0.0: new skill; carries the corrections-become-lessons rule that lived as
  prose in the D5 mains' AGENTS.md (fleet self-improvement PRD P2h).
