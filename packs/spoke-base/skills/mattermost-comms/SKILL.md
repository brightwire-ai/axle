---
name: mattermost-comms
description: >-
  Fleet-wide Mattermost communication standard for every gateway with the
  Mattermost channel (hub and spokes): the message tool surface, starting a new
  thread (newRoot=true, receipt root_id=""), replying into an existing thread
  (replyTo+threadId, never threadId alone), acks and reactions, completion
  updates, long-running session safety, thread-context recovery, residuals,
  customer-safe posting, and links. Use whenever you post, reply, react, or
  start a thread in Mattermost.
metadata:
  owner: axle-platform
  version: 1.9.3
  verification: fixtures/mattermost-comms.eval.yaml
  origin: "seed shared tier; triage KEEP (shipped in spoke-base 0.0.0-dev); 1.1.0 Casey: always link GitHub PRs and file locations; 1.3.0 Casey: paste-safe multi-gh merge blocks; 1.4.0 same-channel newRoot=true and empty root_id receipt; 1.5.0 Casey 2026-10-07: one standard for every Mattermost gateway, tool surface first, REST/token recipes removed; 1.6.0 team-qualified targets (<group_space>/<channel>, <team>/<channel>) for multi-team servers; 1.7.0 Hub Agent posts; 1.8.0 one topic per thread, status says what is live and running in America/Chicago; 1.9.0 Casey 2026-11-11: a Mattermost thread pointer is a /pl/ permalink, never a bare root id; 1.9.1: SiteURL is THREADS_URL or the HUB_CHAT_URL origin, never a tenant hostname; 1.9.2 human-facing status is red, yellow, or green; 1.9.3 AP1 hub escalation mentions human @<hub admin> only, never @hub-admin-assistant"
---

# Mattermost Comms

Fleet-wide standard for communicating in Mattermost. It applies to the hub and every spoke
gateway with the Mattermost channel, to every seat that holds the `message` tool.

## Your tool surface (read first)

Everything you do in Mattermost goes through the gateway. There is no shell, no REST call,
and no bot token you can read: the gateway holds the token and posts as your own bound
account.

| You want to | Call |
|---|---|
| Answer the message in front of you | your normal final reply (auto-threaded) |
| Post into another existing thread | `message(action=send, channel=mattermost, target=<channel>, replyTo=<ROOT>, threadId=<ROOT>, message=…)` |
| Start a new thread (any channel) | `message(action=send, channel=mattermost, target=<channel>, newRoot=true, message=…)` |
| React | `message(action=react, messageId=<id>, emoji=<name>)` |
| Read a channel | `message(action=read, target=<channel>)` only where the gateway enables reads; otherwise the inbound thread context is what you have |

**Targets.** `<channel>` is one of:

- the current channel: its id is in your session key (`…:mattermost:channel:<id>…`); use
  `channel:<id>`;
- another channel in the team you are in: `<group_space>/<channel-name>`, where
  `group_space` (inbound metadata) is the current team's id. "Town Square" with no team named
  means `<group_space>/town-square`;
- a channel in another team: `<team-name>/<channel-name>`, for example `sales/town-square`;
- a channel id (`channel:<id>`), or a DM (`user:<id>`).

A bare name such as `town-square` exists once per team, so on a multi-team server it is
ambiguous: qualify it with the team. Ask only when the person named a team you are not in or
a channel that does not resolve; never claim a channel does not exist because a name did not
resolve.

**Hub Agent.** Posts from the bot `@hub-agent` ("Hub Agent", usually in the `hub` channel) are the
hub: `[assistant] [hub admin <email>]` marks a brief from the hub admin. Answer in that thread like any
request; your reply is relayed to the hub. It is not a person and does not read DMs.

**Ids.** Every send returns a `messageId`; every thread has a root id. Keep the root ids you
will need again (long work, residual threads) in your working notes.

## Where a post lands: pick one

| Situation | Do this |
|---|---|
| Someone wrote to you in a thread; you answer | final reply only; no `message` call |
| Work ran in another session (cron, spawn, other channel) and the result belongs in a known thread | `replyTo=<ROOT>` + `threadId=<ROOT>` (section "Replying into an existing thread") |
| A separate workstream, residual, recovery, or unprompted notice | new root with `newRoot=true` (next section) |
| Nothing here fits | ask in the current thread; do not improvise a channel post |

## One topic per thread

A thread holds one topic. A new decision, a new ticket, or a new piece of work is a new root
(`newRoot=true`) in the same channel. The root's first line links the thread it came from.
The new root is real only when the receipt shows `root_id=""` and `replyToId=""`. Saying a
thread was started is not the receipt. Do not add a second topic to the thread you are in.

## Starting a NEW thread

From a thread-bound session, omitting `replyTo` and `threadId` does **not** start a new root.
A same-channel `message(action=send)` still inherits the current thread while `replyToMode`
stays `all` (receipt stamp `sourceReplyRoute=current-source`).

Force one new root for that send only:

```text
message(action=send, channel=mattermost, target=<channel>, newRoot=true, message=…)
```

- `newRoot=true` (boolean, or the string `"true"`) clears `replyTo`, `threadId`, and
  `messageThreadId` for that send, including values you also passed.
- Use it for every intended new root, same channel or another one.
- Leave `replyToMode` as `all`. Do not turn on `mm-rootid`. Do not combine `newRoot` with a
  reply bind.
- **Receipt proof (required).** `ok:true` and a new `messageId` are not proof. The send
  receipt must show `root_id=""` and `replyToId=""`. A non-empty `root_id` or `replyToId`
  means the post stayed in a thread: do not treat that id as the new root; send again with
  `newRoot=true`.
- **The root post is the whole brief.** The new thread's session starts empty (see "Seed
  the new thread's SESSION" at the end). Write the root so the next turn in that thread can
  act on it alone: goal, links, acceptance, what you will do next.
- **Ban:** never set `newRoot` on an ack, status, completion, or any update that belongs in
  an existing thread.

A child session that must post this root is spawned with `sessions_spawn`
`channelPost=true`. That exposes `message` for that child only. A configured subagent deny of
`message` still wins. Other subagents still have no `message` tool.

If the `message` tool cannot reach the channel, the account binding is missing; ask the
tenant admin (Control API `channel` request) rather than improvising.

## Replying into an existing thread (proactive sends)

**Incident (2026-08-27, `#<tenant>-ops`):** an agent knew the correct originating root,
called `message(action=send, threadId=<that root>)` with **no `replyTo`**, got `ok:true` and a
new `messageId`, and still created an orphan channel root (`root_id=""`). The human had to
chase the ack in the wrong thread. Knowing the root is not enough.

Applies to **every** proactive `message(action=send)` that must land in an existing thread:
acks, ownership locks, status, completion, escalations mirrored to Mattermost, follow-ups
after `sessions_send`, cron announce into a known thread, "corrected into this thread"
reposts.

#### Hard rules (non-negotiable)

1. **Never** send into an existing thread with **only** `threadId=…`.
2. **Always** set `replyTo=<THREAD_ROOT>` (alias `replyToId` if the tool surface uses that name).
3. **Also set** `threadId=<THREAD_ROOT>` to the **same** root id.
4. `THREAD_ROOT` must be a **root post**. Sources: inbound `topic_id`, the session key
   `…:thread:<id>`, or a receipt you verified earlier. Never guess it from an orphan you
   just made, and never pass a reply leaf as the root.
5. **Verify the receipt before calling the work done:** `root_id` must equal
   `THREAD_ROOT`.
   - If `root_id` is `""`, you created a **new channel root (orphan)**. Re-post at once with
     `replyTo`+`threadId` on the **original** root. Do not leave the requester watching the
     wrong thread.
   - If `root_id` is some other id, it is the wrong thread; correct into the intended root.
6. Prefer the **normal final reply** when you are already inside the originating
   thread-bound session; that path is auto-threaded. Use proactive `message` only when the
   work ran in a **different** session and must notify the originating thread.

#### Pre-send checklist (copy into the turn)

- [ ] Intended root id known from inbound metadata, the session key, or a verified receipt
- [ ] `message` args include **both** `replyTo=<ROOT>` and `threadId=<ROOT>`
- [ ] Receipt shows `root_id == <ROOT>`
- [ ] On failure: fix in-thread; do not "also post to channel" as a fallback

#### Anti-patterns (banned)

| Do not | Why |
|---|---|
| `threadId` only | Produced an orphan root on 2026-08-27 despite the correct id |
| Trust `ok:true` without the `root_id` check | Tool success is not threaded delivery |
| Use an orphan id as "the thread" going forward | Fragments the conversation |
| Strip threading after `Invalid RootId` to "just get it out" | Creates orphans |
| Cross-post an ack as a channel root "for visibility" | Duplicates the story; use the originating thread |
| Omit `replyTo` and `threadId` to start a root | A same-channel send from a thread-bound session still threads |
| `newRoot=true` on an ack or status | Forces an orphan root |
| REST calls, `curl`, or reading a bot token | Not available to you; the gateway owns delivery |

## Always reply in-thread

`channels.mattermost.replyToMode` is `"all"` on every Axle gateway (the chart sets it), so
your final reply lands in the thread of the message you answer. Start responses with
`[[reply_to_current]]` as a fallback; the config is the primary mechanism.

## Long-running work & session safety (user-proof)

**Problem class:** one MM thread maps to one OpenClaw session transcript. Concurrent
writers (tools, image gen, subagents, completion wakes, compaction) take a session
write lock. If the lock is held too long, follow-ups fail with
`SessionWriteLockTimeoutError` and the user sees a **silent** bot while channels
still look healthy.

**Hard rule:** never train end users on sessions, locks, `/reset`, or `/compact` as
the primary fix. Platform + agent defaults own this.

Related skill: **`session-concurrency-guardrails`** (diagnostics + recovery ladder).

### Working signal (no jargon, low cost)

- Prefer runtime **progress drafts** / gateway working heartbeat when enabled
  (target: sparse "Still working…" about every **10 minutes** on long runs —
  **no LLM call**).
- Agents must **not** spam "still working" every tool hop.
- If the runtime has not emitted a signal and a turn is clearly multi-minute, one
  short in-thread status is OK; prefer a reaction (hourglass / eyes) plus at most
  one line.
- Silence is a bug. If work is happening, something visible should say so within
  the heartbeat window.

### Heavy work leaves the chat thread

Chat/parent thread = short answers + status.

**Do in an isolated child session** (subagent / isolated run / cron), then post a
**short** result back to the parent thread:

- Image / video generation (especially multi-candidate)
- Multi-subagent fan-out
- Long tool loops (> a few minutes expected)
- Large research or multi-file refactors

**Do not** start a second heavy job on a thread that already has an active run.
That is the common lock-storm trigger.

### When the session is busy, locked, or recovered

1. **Busy / lock timeout (runtime):** expect a **canned** user-visible message
   (no model). Do not invent lock jargon in chat.
2. **Stale lock / corrupt session (runtime recovery):** gateway may open a
   **new thread** in the same channel, post a plain explanation, and continue
   work there. Cooperate: treat the new thread as the live workspace; do not keep
   piling work on the dead thread.
3. **Agent-initiated recovery thread** (if you must continue and the parent is
   wedged and runtime has not recovered yet):
   - Start a **NEW** root post in the same channel with `newRoot=true` (see "Starting a NEW thread").
   - First line plain language, e.g. "Continuing here — the previous thread got
     stuck mid-work."
   - One-sentence what you are continuing; no session keys, lock names, or
     `/reset` instructions for the human.
   - Carry forward only the needed goal/constraints (recover the thread first if
     context thin; see "Recover thread context").
4. **Support/ops:** unstick **server-side** (stale lock release, session rotate,
   gateway restart). Do **not** lead with "please `/reset`."

### Compaction

Auto-compaction/pruning reduces how long locks are held. It does **not** free a
lock held by a stuck writer. Never tell a customer to compact to fix silence.

### Copy bank (user-facing)

- Working: "Still working on this — back shortly."
- Busy: "Still finishing earlier work on this thread; retrying."
- Recovered new thread: "Continuing here so we don't stay stuck on the previous thread."
- Media provider limited: "Image provider is busy/rate-limited; text reply continues without the image."

### Reactions (additions)

| Signal | Emoji |
|---|---|
| Working / long run | ⏳ |
| Recovered / moved thread | ↪️ |


## Recover thread context: never say "I don't have context" first

Sessions can lose context (gateway restart, compaction, session reset). The thread still
exists in Mattermost. If an inbound message references prior discussion you do not
recognize ("should we write a skill for **this**", "what did we decide", any "this/that/it"
with no antecedent), recover before you reply:

1. Read the thread context the gateway attached to the inbound turn (root and recent
   replies).
2. `sessions_history` for this thread's session, then `memory_search` for the topic.
3. `message(action=read, target=<channel>)` where the gateway enables reads.

Only when all of these come up empty, ask one specific question ("Do you mean the invoice
export from Tuesday?"), never a bare "I don't have context."

## Human deliverables: link NEVER a filesystem path (+ long → memo)

**Fleet contract:** AGENTS marker `human-delivery`. The file `docs/human-delivery-contract.md` is not in this repository.

**The user does not have access to the agent's filesystem.** Telling a human "I
wrote it to `~/.openclaw/workspace/report.md`, please review" is a dead end
— they cannot open it. This is a recurring failure. The rule:

> **When you want a human to read or keep something you produced, upload to Google
> Shared Drive (or tenant SharePoint on MS tenants) and put an openable link in the
> message. Never hand a human a local file path as the deliverable.**

Applies to: reports, reviews, plans, proposals, summaries, drafts, runbooks, zips,
exports, packages — anything a person must *read or download* (not a code/config file
being committed to a repo). A filesystem path is fine only when the recipient is
another agent/tool or the artifact is a repo file the user will see via Git/PR.

### Long replies → memo (mandatory)

If the answer would **span multiple thread messages** or is a multi-section
report/plan/review/runbook a human must read end-to-end:

1. Write a **memo** (Google Doc preferred).
2. Post **one short** chat message: what it is, any decision needed, **link**.
3. Do **not** paste the full body into Mattermost.

Chat stays coordination: status, questions, blockers, links, tiny diffs.

**How (mechanics live in the `google-docs` skill — read it for the index-math and
formatting details):**

1. Auth + create via the **`google-drive`** skill. On
   spokes this is Shared Drive SA mode; on the hub it's DWD. Create the doc on a
   **Shared Drive** (`supportsAllDrives=true`), per policy. The removed `scripts/gdrive.sh` helper is not in this repository.
2. Populate/format with the `google-docs` skill. That skill ships `SKILL.md` only; `scripts/write_doc.py` is not in this repository.
3. **⚠️ Make the link actually openable.** A doc the SA creates is, by default,
   readable by *no one* (My Drive) or only Shared-Drive members. Before you post the
   link, confirm the intended reader can open it — either it lives on a Shared Drive
   the human is a member of, or set an explicit permission (e.g. share to the user's
   email, or domain/anyone-with-link reader per the workspace's sharing policy). If
   you post a link the user can't open, you've reproduced the same dead end. Verify,
   don't assume.
4. Post the **`https://docs.google.com/document/d/<id>/edit`** link in your reply,
   with one line of context on what it is.

**Short/inline content stays in chat.** Don't make a Google Doc for a three-line
answer — that's overhead. Use a Doc when the content is long, structured, meant to be
reviewed/kept, multi-message, or you'd otherwise be tempted to point at a file. When
in doubt for anything substantial a human must read end-to-end: Doc + link.

## Acknowledge every inbound message

On every received message, immediately react with 👀 `:eyes:` to signal receipt.

```
message(action="react", messageId=<id>, emoji="eyes")
```

The `messageId` comes from the inbound metadata field `message_id`.

## Completion updates: reply in the originating thread

When finishing work that was requested in a Mattermost thread, post the completion update **as a reply in that originating thread**, never as a standalone root post in an announcement channel.

- **Originating thread exists** → reply there with the result (final reply, or `replyTo`+`threadId` from another session). Do NOT cross-post a duplicate root to another channel.
- **No originating thread** (cron jobs, autonomous or self-initiated work) → post a new root in **Town Square** with `newRoot=true`. Do NOT create new channels for announcements.

Why: a standalone root duplicates context and fragments the story; the requester is already watching their thread.

## Channel etiquette

- Lurk by default — only respond when directly addressed or clearly helpful
- Keep replies concise; avoid document-style formatting in chat
- Use emoji reactions for quick acknowledgments instead of "+1" or "got it" text replies
- Avoid repeating information already visible in the thread
- No markdown tables in chat; use bullets or plain text
- Write like a human, not a report generator

## Reaction quick-reference

| Signal | Emoji |
|---|---|
| Acknowledged / reading | 👀 `:eyes:` |
| Done / completed | ✅ `:white_check_mark:` |
| Blocked / needs input | 🚧 `:construction:` |
| Error / failed | 🚨 `:rotating_light:` |

## Residuals, backlog, and when to start a new thread

Projects leave leftovers. **Do not leave them only in a Mattermost thread** — threads
are discussion, not the system of record. Residuals die in chat.

### Hard rule: threads discuss; cards ship

At project **closeout** (or whenever you would write "optional next / residual / not done"):

1. **Capture every residual as a Planka card** before you walk away.
   - Same project board if the residual belongs to that project: a forked card with label
     `residual` in `Backlog` (`project-close`).
   - Else the `Backlog` of the standing workflow board that owns the surface, in its owning
     Planka project (`board-conventions` section 0: the department's project or
     `Cross-department` on a spoke; `Hub operations` or `Axle platform` on the hub). Boards are
     reached by name through the mcp-planka tools, never by a pasted host or board id.
2. Card must be **self-contained**: goal, origin thread id/URL, acceptance, risk R0|R1|R2,
   blocker/dependency, why it was deferred.
3. In the **originating MM thread**, post a short residual handoff: card titles + board/card
   URLs — then stop listing soft "optional next" prose with no home.
4. Prefer **run residual to completion** in a **new MM thread** when you pull it (see below),
   not as eternal footnotes on the old thread.

### When to stay in-thread vs start a new thread

| Stay in current thread | Start a **new** thread |
|---|---|
| Same goal, same decision context, short follow-up | Residual is a **different workstream** (new image, new plan, multi-hour) |
| Clarifying / verifying the thing just shipped | Origin thread is **done** and residuals would bury the closeout |
| Human is mid-decision on this exact topic | Context is large and the next agent turn would thrash compaction |
| One-liner config after a ship | Work needs its own project board (`project-intake`) |

**Default for deferred multi-step residual:** Planka card now → later **new MM thread**
whose **root post is the full brief** (card URL + acceptance + constraints). Do not
assume the old thread session still holds context (see seed-new-thread rules above).

### New residual thread root post (required shape)

Self-contained. Include at least:
- One-line goal
- Planka card URL(s)
- Acceptance / verify
- Origin pointer (old thread id or "from project X closeout")
- Out of scope

Then run-to-completion in that thread. Close by moving cards Done + one completion reply
in the **new** thread; add a single link-back in the origin thread only if a human is
still watching it.

### What not to do
- End a project with "optional next" bullets and no cards
- File residuals only in MEMORY.md / diary with no Planka home
- Keep piling unrelated harden work onto a finished feature thread
- Start a new thread with a one-liner root (amnesiac session — see seed rules)

### Skill / global doctrine homes
- This section = MM thread/session behavior (fleet-wide via mattermost-comms)
- Card cut + closeout capture = `cards-from-plan` + `project-close` (board rules: `board-conventions`)
- Fleet ship queue kinds = `docs/architecture/release-and-deploy.md` (`docs/fleet-release-queue.md` is not in this repository)

## Customer-safe human surface (mandatory)

**Policy (tenant admin decision):** Shared Mattermost is a **coordination plane**, not a harness dump.
Humans see final answers, intentional pings, and short webhook one-liners — never tool/exec guts.

### Quiet delivery defaults (must be LIVE)

Config (hub + every spoke gateway):

- `channels.mattermost.streaming.mode = "off"` (final replies only)
- `channels.mattermost.streaming.preview.toolProgress = false`
- `channels.mattermost.streaming.progress.toolProgress = false`
- `agents.defaults.compaction.notifyUser = false`
- `agents.defaults.heartbeat.suppressToolErrorWarnings = true`
- `channels.mattermost.replyToMode = "all"`

Do **not** re-enable `streaming.mode=progress` (or preview) in shared/customer rooms “for transparency.”
Debug streaming, if ever needed, is private ops-only (`#openclaw-admin`) and temporary.

### Hard ban list — NEVER post to Mattermost

| Banned | Why |
|---|---|
| Tool/exec failure toasts (`⚠️ 🛠️ … failed`) | Harness noise; confuses customers |
| Truncated shell/command dumps | Looks like secrets; unreadable |
| Raw `spokeSessionKey` / session keys | Internal routing guts |
| Local filesystem paths as deliverables (`/home/...`, `/tmp/...`) | Humans cannot open them |
| Full stack traces / raw exception blobs | Operator debug belongs in logs/Planka |
| Secret-shaped strings (tokens, `Bearer …`, private keys) | Leak risk even if “redacted-ish” |
| Multi-section novels / multi-bubble reports | Use a Google Doc / SharePoint memo + one link |
| Routine skill-bug / info support tickets | Planka only; MM is critical/`notifyAlways` |

If a tool fails mid-turn: fix or note internally; the **final** human reply is a clean status, not the failure toast.

### Status a human can use

Lead with the action already taken. When code is involved, the next line is the color and who
merges. The only colors are red, yellow, and green.

| Color | Who merges | Class token, tooling only |
|---|---|---|
| green | routine auto-merge | `green` |
| yellow | the hub agent merges after the reviewer approves and the checks are green | `a` |
| red | a human merges | `b` and `core` |

A message a person reads says red, yellow, or green. It does not say `core`, `class a`, or
`class b`. The class token stays in the runner body and in `policies/merge-classes.yaml`,
where the merge tool reads it. Do not copy that token into chat.

```
Taken: <what you already did>
Color: <red | yellow | green> — <who merges>    (omit when no code is in play)
Live: <what is true now>
Running: <what is in flight, or nothing> as of <h:mm CT>
Next: <who acts next>
```

An agent handle is @mentioned only when that post asks that agent to respond. On the hub, a
red pull request, or any other blocker, is the notice in `hub-operating-reference`: the human
hub admin (`maintainers` / `@<hub admin>`, never the hub admin assistant), in that thread. A spoke
tells its own person and does not use that handle.

- Times are America/Chicago. A clock time with no zone is CT.
- A job status is not a pull request. Do not say dispatched or PR without an https link in
  that same post. Queued means the job, and you say so. No pull request exists until the
  post contains the pull request URL.
- A running or queued line is allowed only after a read in this turn. The CT time is the
  time of that read. If you have not re-read, say so. Do not claim a state from an earlier turn.
- A raw id (runner, directive, request) is posted only as a link a person can open.
- Post a failure in the same turn you learn it, with the retry already under way or the
  reason it is blocked. Do not wait to be asked.
- Do not end with "say the word" for work a seat can already do. Send it, then say you sent it.

### Ack protocol

| Moment | Signal |
|---|---|
| Received / working | 👀 reaction (or one-word ack) |
| Done | ✅ reaction **or** one short Done line — not both spam |
| Blocked | 🚧 + one question |

No mid-work narration dumps. Chat stays coordination.

### Digest, don't drip

Non-critical fleet noise → Planka card and/or Pulse digest. Mattermost is for **human-needed** signals.

## Best practices (fleet-wide)

- **Residuals → Planka, not chat footnotes.** See the residuals section.
- **One delivery path per message.** Either the final reply in-thread OR a proactive
  `message` send, never both for the same event (double post).
- **New thread = `newRoot=true` + receipt check.** Nothing else starts a root from a
  thread-bound session.
- **Resolve, don't guess.** Use the channel id from your session key or inbound metadata.
  If a name does not resolve, say which channel you need and ask for it; never claim a
  channel does not exist.
- **Show names, not ids,** when you quote thread history to a human; raw user ids are
  unreadable.
- **Don't create channels** for announcements; post a root in Town Square for unprompted
  work, reply in-thread for requested work.
- **Same rules on the hub and every spoke.** Each gateway talks to its own Mattermost
  through its own bound bot accounts; only the account differs.

## Links in chat

Never use relative paths for doc links in Mattermost — it interprets them relative to its own URL.

Always use full absolute URLs for internal services, docs, and dashboards.

### Always link Mattermost threads (mandatory)

When a post names another Mattermost thread a person should open, the same post includes a clickable permalink. A root id, a channel name, or "thread <id>" is not a link — neither is a bare root id plus the channel name.

Shape: `https://<siteUrl>/<team-name>/pl/<rootPostId>`

- `<siteUrl>` is that server's Mattermost SiteURL, no path. On a spoke, use the Threads line in `ENVIRONMENT.md` (`THREADS_URL`), origin only. Do not use the Chat line (`CHAT_URL`): that host is Open WebUI, and a legacy chat origin is not a Mattermost permalink base. On the hub, use the origin of the hub chat link `HUB_CHAT_URL` (skill `hub-fleet-comms`). A spoke's public host has the shape `{slug}-threads.<domain>`; paste the Threads URL, do not assemble a hostname.
- `<team-name>` is the team slug, not the team id. Inbound `group_space` is the team id and is not a path segment. If `THREADS_URL` or `HUB_CHAT_URL` has a team path segment, that segment is the slug. Do not fill a slug from a tenant name.
- `<rootPostId>` is the thread root (inbound `topic_id`, or the `thread:` id in the session key), not a reply leaf.
- The `/pl/` form does not need the channel name. Example: `https://<siteUrl>/<team-name>/pl/<rootPostId>`.
- If SiteURL or the team slug is unknown, say so. Do not leave the bare id as the only pointer.
- Same message. Do not promise the link later.

### Always link GitHub PRs and file locations (mandatory)

When a post names a pull request, commit, branch, or repository file a human must open, **include a clickable absolute HTTPS link in that same post**. Bare identifiers alone are not enough.

| Subject | Required form | Banned as the only pointer |
|---|---|---|
| Pull request | `https://github.com/<org>/<repo>/pull/<n>` (full URL) | `PR 40`, `#40`, `org/repo#40` without URL |
| Commit | `https://github.com/<org>/<repo>/commit/<sha>` or PR URL that contains it | bare short SHA only |
| Branch | link to the branch or its open PR | bare branch name only when the human must open it |
| Repo file / path | `https://github.com/<org>/<repo>/blob/<ref>/<path>` (or `/tree/` for dirs; permalink with commit SHA preferred when citing a specific revision) | bare `path/to/file.yaml`, `owner/repo:path` without URL, workspace paths (`~/.openclaw/...`) |

**Rules**
1. **Same message.** The link sits in the status/completion/handoff message that mentions the PR or file — not "I'll link it later."
2. **Verify before post** when the work is yours: use `github-link-hygiene` (or Control API runner/PR record) so you never invent a PR number or stub `/pull/new/`.
3. **Status card `Where:`** if the artifact is a PR or repo file, `Where` is the URL (or URL + short label), not only a board name.
4. **Multiple items:** one bullet or line per PR/file, each with its own URL.
5. **Still no local filesystem paths** as human deliverables (see Human deliverables above). A GitHub blob URL is the openable form of a pack/repo file.
6. **Citation form in agent notes** (`owner/repo:path`) is fine internally; **Mattermost always gets the https URL.**

**Examples (shape only)**
- Good: `Pack fix: https://github.com/your-org/packs-repo/pull/40`
- Good: `Hub CRM tenants: https://github.com/your-org/fleet-repo/blob/main/hub/values.yaml`
- Bad: `See PR 40` / `see hub/values.yaml` / `wrote spoke-base/skills/mattermost-comms/SKILL.md`

### Paste-safe multi-step `gh` blocks for human merges (mandatory when handing merge to a human)

When a human (especially Casey) must review/merge one or more PRs from their laptop `gh`
console, prefer **one re-runnable fenced `bash` block** over a chain of separate one-liners
or prose-only instructions. Companion procedure: hub skill `github-agent-lifecycle`
(Human merge handoff).

**Why:** Mattermost markdown and smart punctuation routinely break multi-line pastes
(`zsh: parse error near ')'`). A plain bash block with `set +e` is safer and faster to re-run
while checks finish or branches catch up.

**Hard rules for the script you put in chat**

1. One fence: opening ` ```bash ` then the script then closing ` ``` ` — **no nested fences**
   inside the block.
2. Plain ASCII only in the script: no smart quotes, no em-dashes as flags, no chat glosses
   mid-line.
3. Avoid unescaped `$(...)` in *surrounding* prose next to the fence; keep command
   substitution only inside the bash fence if needed at all.
4. Start with `set +e` so already-merged or still-blocked PRs do not abort later steps.
5. Dependency order when multiple PRs; per PR: optional `gh pr checks`, `gh pr update-branch`
   when behind, `gh pr ready` if draft, then
   `gh pr merge <n> --repo <org>/<repo> --squash --delete-branch --auto`.
6. End with `gh pr view ... --json state,mergeStateStatus,statusCheckRollup,autoMergeRequest`
   dumps so a re-paste shows progress.
7. Same message still carries absolute `https://github.com/.../pull/<n>` links (rule above).
8. Single one-liners only when the human asks for one command at a time.

**Fallback if `update-branch` is blocked by protection** (separate short fence is OK):

```bash
gh api -X PUT repos/<org>/<repo>/pulls/<n>/update-branch
```

Then re-paste the main block.

### Identity is enforced by the gateway

Every post goes out as the persona's own bound account. The `outbound-identity-guard`
plugin fails closed: an unbound persona cannot post, and a persona cannot post as another
account or as an admin identity. If a post is rejected for identity, the fix is a binding
change through the Control API, never a workaround.


### ⚠️ Seed the new thread's SESSION, not just the channel (critical)

**Known gap (confirmed 2026-06-26):** a new root you post with the `message` tool reaches
Mattermost but is **not** written into the new thread's OpenClaw **session transcript**.
The session `…:thread:<new_root_id>` is born **empty**, so when someone replies in that
thread you wake up without your own opening post in the transcript.

What works today:

1. **Make the root post self-contained.** It is the only reliable carrier of context into
   the new session: the full brief (question, decision, links, what happens next), not a
   one-liner. Assume the next turn in that thread starts from nothing but this post.
2. **Do not use `sessions_send` to seed a thread session.** It is rejected: _"sessions_send
   cannot target a thread session for inter-agent coordination. Use the parent channel
   session key instead."_ (confirmed 2026-06-28).
3. **On the receiving side,** if you land in a thread whose session looks empty but the
   person references earlier discussion, follow "Recover thread context" above before you
   reply. An empty `sessions_history` is not proof there was no prior context.

If it recurs in a way that hurts a customer, file it with the tenant admin; the clean fix
belongs in the channel plugin (transcribe the agent's own root post as the first entry of
the new session).
