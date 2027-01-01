---
name: premium-model-use
description: "Spend premium (most capable, most expensive) model tokens only on strategy, planning, and research, and hand the deliverables to the hub agents for implementation. A repository change is a hub-runner card (delegating-coding-work), dispatched with runners_create. Applies to any assistant working for a hub admin: Claude Code, Codex, Cursor, Grok, or another. Use at the start of any task, and again whenever the work turns from deciding what to do into doing it. Do NOT use to pick models for hub or spoke gateways; that is the model proxy catalog and budgets. Do NOT use to choose the coding harness or model for a fallback launch; that is delegation."
---

# Premium model use

Premium model tokens are scarce. Spend them on work where a better model changes the answer: strategy, planning, and research. Hand implementation to the hub agents, which run on lower-cost models and work unattended.

A hub-admin assistant that starts the implementation itself follows [delegation](../delegation/SKILL.md) for the harness and model. Routine coding is a Cursor agent on Cursor's default model. Opus 5.5 is reserved for genuinely hard coding, and that launch says why. The hand-off to hub agents below stays on the seat's own chain.

Load this at run time with `docs_read`, repo `platform`, path `docs/skills/hub-admin/premium-model-use/SKILL.md`. It applies whatever tool you are: a chat assistant, a coding agent in a terminal, or an IDE agent.

## What counts as premium

You are on a premium model when either of these is true:

- It is the most capable or highest-priced tier your vendor offers, or a reasoning mode billed above the standard rate.
- It draws on a capped plan or allowance the hub admin pays for personally, such as a seat subscription with a usage limit.

The hub's policy file lists the premium model ids for this hub under `policy.models.premium` (read with `operator_policy`); a model on that list is premium whatever its price. When unsure, assume premium. On the hub, `llmproxy_models` lists the deployment's catalog. The hub agents' own models are set there and are not this skill's concern.

## Premium work: do it here

- **Strategy.** Which problem to solve, in what order, and what to leave alone.
- **Architecture and design.** Options, trade-offs, a recommendation. ADRs and PRDs.
- **Planning.** Break the work into phases and cards with acceptance criteria, owners, and the decisions the hub admin must make.
- **Research.** Read code, docs, logs, and diagnostics until the cause or the answer is known. A read-only diagnosis counts as research. The fix that follows usually does not.
- **Review of a plan or a high-risk diff** when the hub admin asks for it.
- **Work only a human hub-admin session can do**, such as request decisions, Terraform apply, and DNS changes. That is not hub-agent work. Follow its own skill.

## Hand-off work: give it to the hub agents

- Writing or changing code, tests, charts, and config.
- Version pins, image builds, rollouts, and migrations.
- CI fix cycles: rerunning, reading failures, pushing fixes.
- Repetitive edits across many files, tenants, or cards.
- Docs upkeep that follows a decision already made.
- Polling and babysitting: waiting on CI, deploys, or another agent's turn.

## What a premium session produces

End with deliverables an implementer can act on without this conversation:

1. **The plan.** Goal, scope, non-goals, phases, and acceptance criteria for each phase. Name the smallest test that proves each phase works.
2. **Decisions.** What was decided and why. What still needs the hub admin, as a short list of choices.
3. **Cards.** One Planka card per phase or work item, holding the plan text and acceptance criteria. See [planka-desk](../planka-desk/SKILL.md).
4. **The hand-off.** One brief per workstream, sent to the hub agents (below).

Then stop. Check back later through the card or the hand-off thread, not by watching.

## Hand off

1. Put the plan on a Planka card first. The card is the source of truth. The brief points at it. A repository change is that card with `runner: coding`, dispatched with `runners_create` ([Delegating coding work](../delegating-coding-work/SKILL.md), [AGENTS.md](../../../../AGENTS.md)). A Cursor cloud agent or a private worker is the fallback when the runner cannot take it, and that brief posts `## REPORT` on the card.
2. Send other work with `hub_conversation`, `persona` set to the chief of staff (`main` on a default hub) unless the hub admin named a persona. The chief of staff routes the work. See [mattermost-desk](../mattermost-desk/SKILL.md). A repository edit is not this hand-off.
3. Use one hand-off per workstream. Two independent deliverables get two briefs.
4. Tell the hub admin what you handed off, to whom, and where to follow it.

Brief template:

```
Goal: <one sentence>
Card: <Planka card link>
Scope: <what to change>  Not in scope: <what to leave alone>
Acceptance: <checks that prove it is done, smallest test first>
Decided: <decisions already made, so the implementer does not reopen them>
Open: <anything to bring back to the hub admin, or "none">
Report back: <in this thread, on the card, or both>
```

Do not paste hub-agent pack recipes into the brief. Say what and why. The persona runs its own skill for how.

## When implementing here is right

Implement in the premium session only when one of these holds. Say which one in your reply.

- The hub admin explicitly asked you to build it here ("do it yourself", "proceed until complete").
- The hub agents cannot take it: the hub gateway is down or the model proxy is failing. Run [hub-diagnostics](../hub-diagnostics/SKILL.md) first. If the outage itself blocks the fix, fix only what unblocks the hub agents, then hand off the rest.
- The change is smaller than the brief that would describe it, such as a one-line typo or a single value already decided.
- An active security or data-loss incident, where waiting costs more than the tokens.

While you build here, keep the work on a card so a hub agent can take over if you stop: [work-continuity](../work-continuity/SKILL.md).

Draft code written while researching is reference material. Attach it to the card or link a branch. Do not finish it here unless one of the cases above holds.

## Check yourself

Before each step, ask: "Is this deciding what to do, or doing it?" If doing it, and no exception above holds, write the hand-off instead.

Signs the session has drifted into implementation:

- You are editing more than one or two files.
- You are waiting on CI or a deploy.
- You are retrying a failing command.
- You are working through a list of tenants, cards, or pins.

## Do not

- Downgrade the quality of a plan to save tokens. The plan is where the premium tokens pay off.
- Hand off work that is not yet decided. An implementer given an open question either stalls or guesses.
- Hand off work only a human hub-admin session can do.
- Put `model_tier: max` on a card unless the person asked for the max tier. See [The max tier](#the-max-tier).
- Launch routine coding on Opus 5.5, or treat the max tier as that default. The harness and model are [delegation](../delegation/SKILL.md).

## The max tier

`max` is a platform model tier for a review or a planning session, not this skill's own premium allowance. It is opt-in. It is never part of `default`, the run-turn chain, or any automatic escalation.

Set it only when a person asks for max (in chat, or on the card). Write `model_tier` on the card's `card-state.v1` block, then dispatch the card: `POST /api/tenants/<slug>/runners {"cardId": "123456"}` on a spoke, `POST /api/runners {"cardId": "123456"}` for a hub agent (`runners:create`; `cardId` is a 1–32 decimal-digit string, or pass `{"card": "https://boards.example.com/cards/123456"}`), or `runners_create` with the canonical HTTPS `card` URL from hub-admin Axle MCP. A card with `runner: subagent` and `agent: <seat>` runs that seat on the tier; a coding card runs the harness on it. `sessions_spawn` and `sessions_send` do not read the tier. Absent or blank `model_tier` keeps today's chain. A value that is not a known tier is a visible 400, not a silent fallback.

`max` bills through LiteLLM (`litellm/max`: gpt-6-astra-xhigh, then claude-fable-5, then claude-opus-5-max). A spoke OpenAI subscription does not cover it. The call carries the usual per-agent spend tags and `tier:max`. List price is about $10 per million input tokens and $50 per million output tokens.
