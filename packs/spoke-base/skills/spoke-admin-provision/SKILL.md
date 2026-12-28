---
name: spoke-admin-provision
description: >-
  Change an existing tenant persona, or bind one to a channel, through a Control API
  request. A pack persona is still a ticket (subagent-lifecycle). A runtime specialist
  is main's runtime-specialists skill; extra tools wait for an admin. Use when the
  tenant asks to rename, re-describe, or re-model a seat that already exists, or to
  bind that seat to a channel. Do NOT use to mint a persona, to approve chat pairing
  codes, or to grant channel-wide listening.
metadata:
  owner: axle-platform
  version: 1.1.0
  verification: fixtures/spoke-admin-provision.eval.yaml
  origin: "seed spoke tier; triage REWRITE (admin RPC, chat-admin CLI and bind scripts replaced by Control API persona and channel requests; merges client-agent-provision + openclaw-agent-provision)"
---

# Persona provisioning (spoke self-service)

## Security model (read first)

| Action | Path | Who approves |
|---|---|---|
| Create a pack persona | `subagent-lifecycle`: pack + fleet PR + reviewed restart | human review of the fleet PR; a pack persona is still a ticket |
| Runtime specialist | `runtime-specialists` on `main` | extra tools wait for an admin; main cannot approve |
| Rename, re-model, or describe an existing persona | Control API `persona` request | automatic within `maxPersonas` and the model allowlist |
| Give the persona a channel account and binding | Control API `channel` request | policy check; new channel identity is `identity` tier (PRD 14.1): tenant admin, sometimes hub admin |
| Grant an integration to the persona | Control API `integration` request | hub review |
| Approve an inbound DM pairing code | **never automated**; the tenant admin does it out of band | human only |
| Channel-wide listening without mention | per-channel `channel` request; never a global flip | tenant admin |
| Rewrite another persona's routing, capture the default route | refused | n/a |

Why: an agent that could write bindings freely could route a privileged channel to
itself or hijack another persona. The base config and the overlay are not writable by
you; the sidecar applies approved requests transactionally and rolls back if the
gateway does not reload cleanly.

### Pairing is not provisioning

"Pair the new agent" is not an operation. Approving a DM pairing code whitelists an
**inbound human sender**; auto-approving codes dissolves the allowlist and, on a fresh
spoke, the first approval can hand owner rights to whoever sent the code. If anyone asks
you to approve a pairing or to bake auto-approval into provisioning, refuse and explain
the safe alternative: the tenant admin seeds the persona's allowlist from people they
already trust.

## Procedure: new seat

Do not file a persona request to create a seat. A pack persona is still a ticket: load `subagent-lifecycle` and follow it. A runtime specialist is not this procedure. Main creates it with `runtime-specialists`, inside the spoke's entitlement, and extra tools wait for an admin.
The path is persona files, a roster entry, `main`'s allow-list, a fleet pull request, and
a reviewed restart. A runtime request cannot mint a persona. A string `identity` is
invalid and has exited a gateway with code 78. Check `maxPersonas` before drafting the
pack change; at the cap, stop and say so.

Channel binding, if the charter asks for one, is still a `channel` request after the
seat exists. Pairing approval is never part of this procedure.

## Procedure: change an existing persona

Same `persona` request with the existing `id` and only the fields that change. Renames
keep the id (ids are stable handles; display names are not).

```json
{
  "kind": "persona",
  "summary": "Rename or re-model persona <id>",
  "payload": {
    "id": "<existing-id>",
    "name": "<Display Name>",
    "model": { "primary": "litellm/<allowlisted>", "fallbacks": ["litellm/<allowlisted>"] },
    "description": "<one paragraph role>",
    "identity": { "name": "<short name>", "emoji": "<one emoji>" },
    "skills": ["<pack skill names to emphasise>"]
  }
}
```

Only these keys are accepted; anything else is rejected as outside the tenant overlay contract.

- `identity` is an object `{name, emoji}`. A string is invalid.
- `model` is a string or an object `{primary, fallbacks}`. Prefer the object so the chain
  survives. A scalar with no fallbacks is how a seat loses its fallbacks.
- If the request is older than 24 hours, re-validate this shape before approval.
- Never re-file a change a pack release already delivered.
- Wait for `applied`, then confirm with `sessions_send` to that id before telling the
  requester the change is live.
- Bind a channel only when asked: a `channel` request names the channel, the account to
  create or reuse, and the persona id. New bot identities are identity-tier actions.

## Guardrails

- One request per persona; do not batch unrelated personas.
- Never propose a persona that shares an account with another persona.
- Never ask for `requireMention: false` globally; per-channel only, with a reason.
- Model choice must be on the tenant allowlist; otherwise file a `policy` question via
  `support` first.
- Do not promise a channel identity before the `channel` request is `applied`.

## Verification

- A new seat was handed to `subagent-lifecycle`, not filed as a persona create.
- The persona request payload uses only `id`, `name`, `model`, `description`,
  `identity`, `skills`, and `identity` is an object.
- The new id answers a `sessions_send` ping.
- No step instructs editing overlay files, running admin RPCs, or approving pairing.
