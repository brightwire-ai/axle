---
name: spoke-client-setup
description: "Connect a spoke user's local assistant (Claude Code or any other harness) to Axle MCP as that user. The server is the authority. Use when setting up the client, opening a draft on the spoke content repo, or handing work to the spoke agent."
---

# Spoke assistant client setup

Load this at run time with `docs_read`, repo `platform`, path `docs/skills/spoke/client-setup/SKILL.md`. The product rules are [the spoke-user assistant PRD](../../../prd/spoke-user-assistant-prd.md). The implementation order is [the plan](../../../plan/spoke-user-assistant-plan.md).

You are the signed-in person. A spoke user can request a production publish and cannot approve it. A spoke admin can approve that spoke only. You never take the spoke agent's identity.

The tool list below is the copy a harness may put in its own allow-list. The server decides. A name that is missing locally makes the harness ask before it calls. A name that is present locally cannot make the server allow a call this role refuses. Do not add tools that are not in this list. Do not treat a home-directory settings file as the grant. The chart does not install one.

Until the spoke catalog is deployed, the server does not advertise the tools marked planned. Do not invent stand-ins. Use the user's own git only for branches the spoke runner policy would have allowed, and do not merge.

## Sign in

1. Register the harness as a public client of the spoke's realm, the realm for that one spoke.
2. Sign in as the person. The session is that realm only.
3. A second spoke is a second sign-in. Do not send one spoke's token to another spoke's tools. Do not put a slug in a tool argument. The binding is the spoke.
4. Confirm the role before the first write. A spoke user stops at a request. A spoke admin of this spoke may approve this spoke's production publish.

Hub-admin tools, hub decision tools, and `repos_pull_merge` are not in this session.

## What you spend

Drafting on the laptop uses the person's model subscription. It is not the spoke's API budget. After the person says to finish and ship, the spoke agent runs on the spoke's budget. Do not send the drafting loop through a spoke model key.

Spoke text you read is sent to the model vendor on the person's contract. Say so before the first read of spoke content in a new session. When the spoke has redacted reads turned on, you receive identifiers and titles.

## Draft a pull request

Call `spoke_runner_create` (planned). You do not pass a slug. The result is a draft. Review stays on. Paths the policy allows are wiki, datasets, dashboards, content, and site source. A workflow path is refused. You cannot turn review off.

You do not merge. You do not mark the draft ready.

| Colour | Who merges | What you do |
|---|---|---|
| Green | The spoke's reviewer, then the control plane | Hand off. The spoke agent finishes |
| Yellow | A hub agent | Hand off and say the draft looks yellow |
| Red, including workflow files | The hub admin | Stop. Ask the person. Do not edit `.github/**` |

A merge of site source to the default branch updates the dev site. That merge waits for this spoke's admin until the spoke has opted that path into green. Production is a separate publish request.

## Finish and ship

When the person asks you to finish and ship:

1. File `spoke_handoff` (planned) with the draft pull request and a short instruction. This creates the Control API request and the Planka card.
2. Name a Mattermost or Teams thread only when the person asked for a post.
3. Stop. The spoke agent runs checks, may fix small issues on that draft, and merges or escalates.
4. Read the result on the request and the card. The thread, when there is one, gets the same result from the labeled assistant account.

The post is `<name> (via assistant):` followed by the result. You do not post as the person's own chat account. You do not post as the spoke agent.

## Publish the website

A spoke user files a `site-publish` request and stops. A spoke admin of this spoke approves, cancels, or rolls back on the existing publish path. Approving stores that person. You do not approve from a spoke-user session, and you do not type an approver's email into a tool to stand in for the group.

## Local files

The workspace stays on the laptop. The spoke receives the pull-request changes, the request, the card, and the posts the person asked for. Do not upload the workspace, a credential file, or a chat token. No deploy, migrate, or restart secret belongs in the harness.

## Client tool list

Copy these ids. For Claude Code, each id is allowed as `mcp__axle__<tool_name>`. Other harnesses use the id unchanged.

| Id | Spoke user | Spoke admin of this spoke | When |
|---|---|---|---|
| `docs_list` | yes, `docs/skills/spoke/**` only | yes, same | planned for this role. Hub admins can read this page today |
| `docs_read` | yes, same tree | yes, same | planned for this role |
| `spoke_runner_create` | yes | yes | planned |
| `spoke_handoff` | yes | yes | planned |
| `tenants_requests` | yes, this spoke | yes, this spoke | planned on this catalog |
| `requests_get` | yes, this spoke's requests | yes | planned on this catalog |
| Site-publish request | yes | yes | planned on this catalog. The Pulse page works today |
| Site-publish approve, cancel, rollback | no | yes, this spoke | the existing publish path |

Leave these out of the allow-list: `repos_pull_merge`, `runners_create`, `requests_approve`, `requests_reject`, `requests_close`, `requests_applied`, `requests_comment`, `requests_comments`, `hub_conversation`, and every `planka_*` and `mattermost_*` tool from the hub catalog.

The live catalog wins when it disagrees with this table. Read `operator_capabilities` after sign-in and follow that.
