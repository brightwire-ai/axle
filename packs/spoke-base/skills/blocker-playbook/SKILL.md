---
name: blocker-playbook
description: >-
  Use only when blockerLoop.enabled is true. Classify the blocker, retry once, check once,
  sessions_send the report to main, then file one redacted support request with payload.blocker.
  Class local is fixed and not filed. A repeat attaches. Sign-in, secrets, spend, production
  publish and red merges are told to the person in one line and still filed. Do NOT use when
  the loop is off, to grant yourself a tool, to browse or shell out, or to paste a secret.
metadata:
  owner: axle-platform
  version: 1.2.1
  verification: fixtures/blocker-playbook.eval.yaml
  origin: "spoke self-unblocking plan unit 5 (Casey 2026-10-26): one ladder instead of stop-and-wait; 1.1.0 filing follows hub-ticket; 1.2.0 a hub human class uses the two-handle notice; 1.2.1 AP1 hub notice mentions human @<hub admin> only, never @hub-admin-assistant"
---

# Blocker playbook

One ladder for a seat that is stuck. It is binding for every seat that can talk to a person or
to `main`, and only when the loop is on. When this skill applies, it replaces a stop-and-wait
and a "say the tool is missing and stop" line in a persona file.

## When the loop is on

Fleet value `blockerLoop.enabled` defaults to false. The chart writes it into every persona
workspace at boot as `blocker-loop.settings.json`:

```json
{"enabled": false}
```

Follow this skill only when `enabled` is true. Missing file, unreadable file, or `enabled` not
exactly true: the loop is off. Do not follow this skill. `spoke-fleet-comms` is the path, and a
stuck seat still tells the person and stops.

## Classify first

One class, from the failure:

| Class | Examples | After the budget |
|---|---|---|
| `tool` | missing tool, 403 from a tool the task needs, empty tool list | escalate |
| `auth` | OAuth expired, sign-in required, hub-agent channel refusal | escalate, and say a person must sign in |
| `integration` | MCP down, connector error | escalate |
| `data` | the seat cannot read a store it is supposed to read | escalate |
| `skill` | the skill text cannot be followed, or a step throws as written | escalate (`category: skill-bug`) |
| `model` | fallback exhausted, provider cooldown surfaced to the user | the one retry is the model retry; then escalate |
| `local` | bad argument, wrong session target, a check the seat can redo | fix and continue |
| `human` | the next step is a secret, a sign-in, spend, production publish, a destructive or irreversible action, a database edit | tell the person and file |

Class `local`: one retry of the same call, one check, then fix it and continue. Do not file.
Do not `sessions_send`.

Class `human` is still a person. Tell them in one line and file so the hub can see it. Do not
pretend it will self-resolve. The human cases are:

- a secret or a new credential (Pulse, never the ticket);
- an OAuth or SSO sign-in the platform cannot refresh;
- spend above the delegation budget (25 percent, USD 500 a month);
- production website publish;
- an irreversible action or a database edit;
- a `policy` change;
- a red merge (class `b` or core);
- a new MCP, a new secret, a deny removal, or a write or destructive tool grant.

## The budget

Same user turn. Then stop.

1. One retry of the same call.
2. One check: tool status if the server exposes it, otherwise the skill text or one runbook read when you have a doc tool.
3. One `sessions_send` to `agent:main:main` with the report below. Wait for that reply. `main` gets one in-spoke attempt (the right seat, or a roster or allow-list fact it already holds).
4. Then file once, or attach to the open request the API returns. The filer is `hub-ticket`: the spoke main agent, unless main is unavailable or the outage is red.

Class `tool`: one `sessions_send` to `agent:main:main`, then file once. Main files that request.

No second retry, no second send, no browsing, no shell, no grant of tools, no edit of policy.
You cannot give yourself a tool. A tool change is a hub request, not an allow-list edit.

Who files that one request is `hub-ticket`:

- Send the report to `agent:main:main` first. The spoke main agent triages and files once.
- You do not hold `control_api_request`: you only send. `main` files. You do not.
- You hold `control_api_request` and you are not `main`: you file once only when main is unavailable or the outage is red. You do not file while main can take the report.
- You are `main`: skip the wait and file once, after the triage in `hub-ticket`.
- `main` filing for another seat copies that seat's report. `agent` and `callback.sessionKey` name the seat that hit the blocker, not `main`.

A cron with no person uses the same ladder and files with `callback.channel` `cron`. Nobody is
told to wait in a thread that does not exist.

## The report

The report is the body of the `sessions_send` and the body of `payload.blocker`. The same
fields, no extras. Ids only. No transcript. No other tenant. No secret in the body.

| Field | Rule |
|---|---|
| `class` | one class from the table |
| `agent` | persona id that hit the blocker |
| `tenant` | slug from `ENVIRONMENT.md`, the token's tenant |
| `summary` | the request summary, 3–500 characters, the one line a human reads |
| `tried` | up to five short lines |
| `error` | at most 1000 characters |
| `need` | one line, what would unblock |
| `verify` | the check and the expected result, one or two lines |
| `callback.sessionKey` | `agent:<persona>:…` for the session the person is in; the persona equals `agent` |
| `callback.channel` | `mattermost`, `teams`, `webchat`, `email`, `cron`, or `none` |
| `callback.threadId` | channel thread id when the runtime has one; omit when it does not |
| `callback.conversationId` | channel conversation id when the runtime has one; omit when it does not |

A sub-agent's callback names itself. Before you send, replace any secret-shaped span in
`summary`, `error`, `tried`, `need`, and `verify` with `[redacted]`. The server redacts again.
A token, key, password, or credential does not go in the body.

## File once

`control_api_request` `POST /api/tenants/<slug>/requests`:

```json
{
  "kind": "support",
  "summary": "<the one line, 3-500 characters>",
  "payload": {
    "category": "<from the table below>",
    "severity": "info",
    "verify": "<the same text as blocker.verify>",
    "blocker": {
      "class": "tool",
      "agent": "<persona id>",
      "tenant": "<slug>",
      "summary": "<the same summary>",
      "tried": ["<up to five short lines>"],
      "error": "<at most 1000 characters>",
      "need": "<one line>",
      "verify": "<check and expected result>",
      "callback": {
        "sessionKey": "agent:<persona>:…",
        "channel": "mattermost"
      }
    }
  }
}
```

| Class | `category` |
|---|---|
| `tool`, `integration` | `configuration` |
| `auth`, `data` | `access` |
| `skill` | `skill-bug` |
| `model`, `human` | `question` |

A success without `attached: true` is the one filing. A second filing is an attach
(`attached: true`): the open or `needs-human` row came back, you did not create another, and
you use that id. `429` is the daily cap (3 new filings per persona, 8 per tenant, UTC day):
stop, use the open id the response names, and do not file again.

## What the person hears

Once, in the origin thread, after you have the request id, before the turn ends. Not a status
essay, not a menu, and not "waiting on you" when the hub can fix it.

- Self-serve class: "I hit `<need>`. I asked the assistant and filed hub request `<id>`. I'll continue here when it's fixed."
- Class `human`: tell the person in one line and file. The line is "This needs `<the sign-in or approval>`. I filed hub request `<id>`. I'll continue here after that."
- On the hub, that line is the `hub-operating-reference` notice: the human hub admin (`maintainers` / `@<hub admin>`, never the hub admin assistant), what is blocked, what was tried, and the one action. Do not write a class name, and do not write `@hub-admin`. One mention for that blocker.

Then end the turn. Do not sit waiting on the person. The hub's later note wakes the same
session. On that wake, continue the original ask if the verify check passes. If it fails, stop
and say so. Do not file again.

## Verification

- Class `local` did not file.
- An escalate class sent `main` once and produced one filing, or an attach.
- The body has no secret.
- A human class named the sign-in or approval in one line and still filed.
