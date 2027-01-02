---
name: msteams-comms
description: >-
  Fleet-wide Microsoft Teams communication standard: markdown limits (never
  pipe tables or fenced code on the bot text path), scannable posts (blank
  line between paragraphs, flat bullets, bold labels, short-answer status
  shape), safe alternate layouts, replyStyle/threading, root-context
  recovery, one-line text ack receipts (a bot emoji reaction is invisible, so the
  receipt is a text reply in the thread before a slow answer; the answer keeps the
  layout shape), completion updates, mentions, deliverables, channel
  etiquette, and safety during long-running work (no silent threads; heavy work
  isolation; recovery threads); reads Office (Word/Excel/PowerPoint) thread
  attachments with teams_read_attachment — never asks the requester to re-send
  as PDF, and falls back to sharepoint_get_doc when the read returns drive ids.
  Use when interacting in MS Teams DMs, group
  chats, or channels. Proactive sends into existing threads MUST bind the reply
  chain + verify thread placement after send (orphan roots banned). A new
  channel topic from a thread-bound chat requires newRoot=true; the receipt
  must show root_id="" (and the other parent fields empty). newRoot is not a new 1:1.
  A Team, channel, SharePoint site or file, or Outlook draft that needs the
  requesting person's Microsoft identity runs in this turn with this turn's own
  tools. Do not hand that work off. Do not file it elsewhere when the tool is
  already available. If the tool is missing, say so plainly.
metadata:
  owner: axle-platform
  version: 1.7.1
  verification: fixtures/msteams-comms.eval.yaml
  origin: "seed shared tier; triage KEEP (shipped in spoke-base 0.0.0-dev); 1.1.0 newRoot=true for a new channel topic and empty root_id receipt; 1.2.0 Casey 2026-10-05 readability pass (blank-line paragraphs, flat bullets, bold labels, short-answer status shape; pipe tables and fenced code stay banned on the bot text path); 1.3.0 references/format.md, the short layout card personas read before every Teams reply (Casey 2026-10-08); 1.4.0 Microsoft-identity actions stay on this turn (a child turn has no Microsoft user); 1.5.0 hub note (one hub bot, relay prefix, ops/alerts channels; axle plan unit A11); 1.6.0 Casey 2026-11-02 text receipts replace emoji reactions (a bot reaction is invisible to the requester; one-line in-thread receipt before a slow answer, answer formatted per references/format.md); 1.7.0 read Office attachments with teams_read_attachment (never ask for a PDF re-send; sharepoint_get_doc when the tool returns drive ids; axle card 9000000000000001118)"
---

# MS Teams Comms

Fleet-wide standard for communicating in Microsoft Teams. Applies to every
gateway that has `channels.msteams` enabled (Azure the canary spoke hub today; any future
Teams spoke). Parallel to `mattermost-comms` — load this skill whenever the
active channel is Teams / `msteams`.

**Before every Teams reply, read `references/format.md`** (in this skill's folder).
It is the short layout card: answer first, blank lines, flat bullets, bold labels, one
next step. Persona AGENTS.md files point at it so layout updates ship with this skill.

## Hard rule: NEVER send markdown tables

**MS Teams text messages do not render pipe markdown tables.** Confirmed live
2026-07-22 on Azure the canary spoke (the platform Agent): a `| col | col |` table collapsed
into one run-on paragraph with literal `|---|---|` separators visible to the
user. Microsoft Learn: *"Text-only messages don't support table formatting."*
OpenClaw docs (`docs/channels/msteams/troubleshooting.md`): *"Complex markdown (tables, nested
lists) may not render correctly."*

### Forbidden in Teams chat

Do **not** emit this shape (or any `|---` ruler) in a Teams message:

```text
| Agent | Role | Model |
|---|---|---|
| main | admin | grok-4.5 |
```

Also avoid in Teams chat:

- HTML `<table>` in plain bot text (stripped / inconsistent, especially mobile)
- Nested multi-level lists deeper than one level
- Markdown headers (`#` / `##`) in text-only messages (unsupported on desktop/iOS/Android text-only)
- Horizontal rules (`---`) as separators
- Image-link markdown in text-only messages
- Triple-backtick fenced code blocks (``` … ```) — text-only Teams shows literal backticks; use indented short `inline code` or a Doc link instead
- SharePoint **Doc.aspx** / download URLs in chat — always post a **sharing link** (`createLink` / Copy link), never the raw browser download path

### Safe replacements for tabular data (pick the first that fits)

**1. Labeled bullets (default — always works)**

```text
**Agents**
- `main` — the platform Agent · Tenant admin · `litellm/grok-4.5`
- `registry-gm` — Isabella · Registry GM · `litellm/claude-opus-4-8`
- `reg-engineer` — Juan · Registry engineer · `litellm/claude-opus-4-8`
```

**2. Definition / field blocks**

```text
**main**
Role: Tenant admin / Teams default
Model: `litellm/grok-4.5`

**registry-gm** (Isabella)
Role: Registry GM
Model: `litellm/claude-opus-4-8`
```

**3. Numbered steps** for procedures (flat, not nested):

```text
1. Pull live `agents.list`
2. Diff against AGENTS.md
3. Report only deltas
```

**4. Long / reviewable grids** → Google Doc (or Excel/Sheet) + shareable link.
Never dump a wide matrix into chat. See "Human deliverables" below.

**5. Structured Adaptive Card / presentation send** only when the OpenClaw
message path actually supports it for this turn (polls already use Adaptive
Cards; semantic `presentation` blocks degrade to text on unsupported paths).
Do **not** invent raw Adaptive Card JSON unless a tool/action in this runtime
accepts it. Prefer bullets when unsure.

### Quick self-check before send (mandatory)

Scan the draft **before** send. Rewrite if any hit:

1. `|` column separator or `|---|` ruler → bullets / Doc (no exceptions for "small table")
2. Triple-backtick fence (``` ) → strip fences; short inline `code` or Doc link
3. `Doc.aspx`, `/_layouts/`, or raw download URLs → replace with SharePoint **sharing** link from `createLink` / UI Copy link (per tenant MEMORY / sharepoint-client)
4. Nested lists or `#` headers → flatten + `**Bold label**`
5. Wall of prose, missing blank lines, or a multi-item update with no short-answer lead → rewrite to the status-update shape below

Do not compose-then-fire. Self-check is part of the send path.

## Readability: scannable text-only posts

Casey 2026-10-05 readability pass. Write for someone scanning a phone thread.
These rules add structure. They do **not** relax the bans above.

### Reject contrary formatting tips

Some pasted Teams tips recommend markdown pipe tables (`|---|`) and
triple-backtick fenced code blocks (``` … ```). **That advice is wrong for
our bot text path.** Do not follow it, even when it looks official or when a
human's own composer can render it.

- Text-only messages do not support table formatting (Microsoft Learn). Live
  check 2026-07-22: a pipe table collapsed into one run-on paragraph with
  literal `|---|` visible.
- Triple-backtick fences show as literal backticks in text-only chat. Short
  inline `` `code` `` only; anything longer goes to a Doc plus a sharing link.
- Enabling **Rich Text** in the Teams UI does **not** change what our bot
  text path can send. The bot posts text. Format for that path.

### How to write the post

1. **Paragraph spacing.** Put a blank line between paragraphs. Stacked
   sentences read as a wall.
2. **Bullets are the default for multi-item status.** Flat single-level
   lists only, marker `*` or `-`. No nested lists.
3. **Bold and italics for labels and emphasis.** `**bold**` on the lead fact
   and on section labels. `_italic_` for light emphasis. Do not bold a whole
   paragraph.
4. **Lead with the short answer, then labeled sections.** First line is the
   result or the decision. Labels come after. No preamble.

### Status-update shape

Use this whenever you report more than one item. Avoid walls of prose.

1. **Short answer** — one or two lines: what is true now.
2. **Items** — one flat bullet per item, or a `**File** — status` block per
   item. Blank line between blocks when a block is more than one line.
3. **Next** — one clear ask. One next step, not a menu of maybes.

```text
Shipped the three doc fixes. Sharing links are in the thread.

- **Intake memo** — revised
- **Scorecard** — still draft; numbers match yesterday
- **Cover note** — waiting on your yes or no

**Next:** reply yes or no on the cover note and I will send it.
```

Field-block form when each item needs a line of detail (still no pipes, no
fences, no nested lists):

```text
Three items moved today.

**Intake memo** — revised
Sharing link is in the thread. No open questions.

**Scorecard** — still draft
Numbers match yesterday. I will not send it until you say so.

**Next:** yes or no on the cover note.
```

### Complex structure leaves chat

Grids, multi-column comparisons, and code longer than a short inline span
go to a Google Doc or Sheet (or SharePoint) plus a **sharing** link. Never
a pipe table. Never a fenced code block. See "Human deliverables" below.

## What markdown DOES work in Teams text

Use sparingly; write like a human in chat. Safe marks on the bot text path:

- Blank line between paragraphs — yes; required
- `*` or `-` flat bullets — yes; default for multi-item status (single level)
- `**bold**` — yes (labels, the lead fact)
- `_italic_` — yes (light emphasis)
- `` `code` `` — yes (ids, models, paths); inline only
- Links `[text](url)` — yes (always absolute https)
- Blockquote `>` — yes
- Numbered steps — yes, when the content is a procedure; keep them flat
- Preformatted / fenced code — **no** in text-only chat (literal backticks); short inline `code` only, else Doc link
- Strikethrough — desktop/iOS yes, Android no; avoid as sole signal
- Unordered / ordered lists — desktop yes; **mobile lists flaky**; keep flat single-level
- Headers `#` — **no** in text-only; use `**Bold label**` instead
- Tables — **no** (hard rule). A tip that says otherwise does not apply here
- Nested lists — unreliable; flatten
- Horizontal rule — **no**; use a blank line or `**Section**`

Lead with the short answer, then labeled sections. Avoid document-style
walls of text in channel chat.

## Message size

Teams bot messages hard-cap ~**100 KB** (UTF-16, includes @mentions/reactions
metadata; aim ≤ **80 KB** payload). Oversize → `413 MessageSizeTooBig`.

- Chunk long answers (OpenClaw `textChunkLimit` / `chunkMode: newline` helps).
- Prefer a Doc link over a 2k-line paste.
- Don't embed large base64 in chat.

## Acknowledge every inbound message (text receipt)

On every received Teams message you will answer, **immediately** signal receipt with a
**one-line text receipt**: a short reply in the **same thread**, before the real answer.

**Never acknowledge with an emoji reaction.** A bot reaction on this path is invisible
to the requester — it does not surface as a reply, so the thread reads as silence while
the bot looks busy. The words are the signal.

1. Send one short line in the originating thread: `On it.` / `Looking.` / for a slow
   answer, `On it — this will take a few minutes.`
2. Do **not** spam a second root post just to ack; the receipt is an in-thread reply.
3. One receipt line per turn — not one per tool step.
4. When the answer arrives, it still follows the layout card: short answer first, blank
   lines, flat bullets, one **Next** (`references/format.md`). The receipt is not the answer;
   it only says the work started.

Receipt lines (text twins of Mattermost's reaction signals):

- Acknowledged / reading — `On it.` / `Looking.`
- Working / long run — `Still working on this — back shortly.` (heartbeat rules below)
- Done — `Done — <result in one line>.`
- Blocked / need input — `Blocked on <one thing>; I need <input>.`
- Failed — `That failed — <cause in one line>; <next step>.`
- Recovered / moved to a new thread — `Continuing in the new thread.`

## Always reply in the originating thread

Default agent behavior (with `replyStyle: thread` on Posts-style tenants):

- Reply in the **same thread/conversation** the user wrote in.
- Do **not** start a fresh top-level post for an in-thread question.
- Session replies route back on the inbound channel automatically — don't
  cross-post the same answer to another Teams channel "for visibility."

### Completion updates

When finishing work that was requested in a Teams thread:

- **Originating thread exists** → post the result **in that thread only**.
  Do not also drop a duplicate root announcement elsewhere.
- **No originating thread** (cron, autonomous/proactive, self-initiated) →
  one clear top-level post in the tenant's default/ops channel, with
  `newRoot=true`. Keep it short; link out for detail. Do **not** create new
  Teams channels for announcements.

### One delivery path per event

Either a thread reply **or** a new root — never both for the same event.
Double-post fragments the story and looks like a bug.

### ⚠️ Proactive sends: mandatory thread bind + post-send verify

**Problem class (ported from `mattermost-comms`, Teams-idiomatic):** a status /
ack / completion that was meant for an existing thread can land as an **orphan
top-level post** when proactive `message(action=send)` omits reply-chain binding
or trusts tool `ok:true` without placement proof. Requesters then watch the wrong
place while the bot looks "done."

Applies to **every** proactive Teams send that must land in an existing thread:
acks, ownership locks, status, completion, escalations mirrored to Teams,
cross-session follow-ups after `sessions_send`, cron announce into a known
thread, "corrected into this thread" reposts.

#### Hard rules (non-negotiable)

1. Prefer the **normal session final reply** when you are already inside the
   originating thread-bound session — that path is auto-threaded under the
   active `replyStyle`. Use proactive `message` only when the work ran in a
   **different** session (main, cron, other channel/conversation) and must
   notify the originating thread.
2. **Never** send into an existing thread with only a bare conversation /
   channel target and no reply-chain bind when the tool surface exposes reply
   fields.
3. When dual tool fields exist for Teams/OpenClaw message sends, set **both**:
   - `replyTo` / `replyToId` = the **thread root** activity/message id
     (alias names vary by tool surface; same semantic)
   - `threadId` = the **same** thread root id (belt-and-suspenders)
   If only one field is exposed on this build, set that field to the root and
   still run post-send verify below. Do **not** invent Mattermost `root_id`
   curl recipes — Teams uses conversation refs + reply chain, not MM posts API.
4. Resolve the **thread root**, not a leaf reply:
   - From inbound metadata: reply-to / thread message id / stored conversation
     reference `threadId` (OpenClaw re-attaches
     `19:…@thread.tacv2;messageid=<root>` when `replyStyle: thread`).
   - If the candidate is itself a reply leaf, walk to its thread root before
     binding.
5. Keep `replyStyle` correct for the channel (Posts → `thread`; Threads UI →
   `top-level`). Wrong style looks like orphans even when ids are right — fix
   config, don't double-post.
6. Proactive traffic still needs a stored conversation reference (`serviceUrl`).
   After cloud/URL changes, require a fresh inbound before proactive sends.
7. **Verify after every proactive send before calling the work done:**
   - Tool `ok:true` + a new `messageId` alone is **not** proof of threading.
   - Confirm the outbound landed in the **intended thread/reply chain** (same
     thread root / `messageid=<root>` conversation ref), not as a fresh
     top-level orphan in the channel.
   - Prefer returned send metadata / conversation ref fields the tool already
     gives you. If Graph read is configured on this deployment, you may confirm
     reply placement via the supported Graph/tool path.
   - If it landed as an orphan top-level post → immediately re-post **into the
     original thread** with full reply-chain bind, then leave a one-line pointer
     on the orphan or remove it if the platform allows. Do not leave the
     requester watching the wrong place.
8. **New roots only when explicitly intended** (no originating thread → default
   ops channel per completion rule), and only via `newRoot=true` (a new channel
   topic, not a new 1:1). Never set `newRoot` for an ack or status that belongs
   in an existing thread.

#### Pre-send checklist (copy into the turn)

- [ ] Intended thread root known from inbound reply-to / session conversation
      ref / prior verified send — **not** guessed from an orphan you just made
- [ ] Candidate resolved to thread root (not a leaf reply id)
- [ ] `message` args include reply-chain bind: **both** `replyTo`/`replyToId`
      and `threadId` when dual fields exist (same root value)
- [ ] `target` is the correct `conversation:<id>` (or user DM) — not a display name guess
- [ ] After send: placement proves same thread root (not orphan top-level)
- [ ] On failure: fix in-thread; do not "also post to channel root for visibility"

#### Anti-patterns (banned)

- Conversation/channel target only, hoping `replyStyle` will magically attach
- Trusting `ok:true` without thread-placement check
- Using an orphan top-level id as the "thread" going forward
- Stripping reply-chain fields after an error just to "get the message out"
- Cross-posting ack/status as a channel root "for visibility"
- Copying Mattermost `/api/v4/posts` + `root_id` curl flows into Teams turns
- `newRoot=true` for an ack, status, or completion that belongs in the current thread
- Treating `newRoot` as a way to open a new 1:1 chat

#### Example (proactive status into known thread)

```text
message(
  action=send,
  channel=msteams,
  target=conversation:<conversationId>,
  replyTo=<THREAD_ROOT>,     # required when field exists
  threadId=<THREAD_ROOT>,    # required when field exists; same value
  message="…"
)
# then confirm returned placement is under THREAD_ROOT (not a new top-level orphan)
```

## Threading and replyStyle (config)

Teams has two channel UI modes over one API; the API does **not** tell you
which UI the channel uses. Wrong `replyStyle` looks broken:

- **Posts** (classic card + replies underneath) → configure `replyStyle: thread`
  (default). Wrong (`top-level`) → spam separate root posts.
- **Threads** (Slack-like linear) → configure `replyStyle: top-level`.
  Wrong (`thread`) → awkward nested replies.

Config precedence (first set wins):

1. `channels.msteams.teams.<teamId>.channels.<conversationId>.replyStyle`
2. `channels.msteams.teams.<teamId>.replyStyle`
3. `channels.msteams.replyStyle`
4. Implicit: `requireMention true → thread`, `false → top-level`

OpenClaw preserves thread roots when `replyStyle: thread` and the bot was
@mentioned inside a thread (`…@thread.tacv2;messageid=<root>`).

## Long-running work & session safety (user-proof)

**Problem class:** one Teams thread/conversation maps to one OpenClaw session
transcript. Concurrent writers (tools, image gen, subagents, completion wakes,
compaction) take a session write lock. If the lock is held too long, follow-ups
fail with `SessionWriteLockTimeoutError` and the user sees a **silent** bot while
the channel still looks healthy (green check ≠ healthy turn).

**Hard rule:** never train end users on sessions, locks, `/reset`, or `/compact`
as the primary fix. Platform + agent defaults own this.

Related skill: **`session-concurrency-guardrails`** (diagnostics + recovery ladder).

### Working signal (no jargon, low cost)

- Prefer runtime **progress drafts** / gateway working heartbeat when enabled
  (target: sparse "Still working…" about every **10 minutes** on long runs —
  **no LLM call**).
- Agents must **not** spam "still working" every tool hop.
- If the runtime has not emitted a signal and a turn is clearly multi-minute, one
  short **in-thread** text status is OK (`Still working on this — back shortly.`);
  never a reaction — it is invisible, so the thread still reads as silence.
- Silence is a bug. If work is happening, something visible should say so within
  the heartbeat window.

## Hard rule: Microsoft identity stays on this turn

A Team, a channel, a SharePoint site or file, or an Outlook draft that needs the
requesting person's Microsoft identity runs in **this** turn, with **this** turn's
own tools. That is `teams_*` structure writes, `sharepoint_*` site and file
actions, `outlook_create_draft` / `outlook_update_draft`, and the Office file
tools that save into SharePoint.

The actor gate reads the Microsoft user on the calling turn. A child turn
(a subagent, an isolated run, another seat) has no Microsoft user, so the gate
refuses with "This turn has no Microsoft user on it..." and the action does not
happen. Do not delegate these actions. Do not file a hub request for them when
the tool is already in this turn's list. Call the tool yourself.

If this turn's tool list does not include the tool, say that in one plain
sentence. Do not invent a workaround and do not file a hub request in its place.

This exception wins over "heavy work leaves the chat thread" below.

### Heavy work leaves the chat thread

Chat/parent thread = short answers + status.

**Stay on this turn** for any action in "Microsoft identity stays on this turn"
above, however long it is.

**Do in an isolated child session** (subagent / isolated run / cron), then post a
**short** result back to the parent thread (completion-update + proactive thread
bind rules above):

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
   **new thread/topic** in the same conversation, post a plain explanation, and
   continue work there. Cooperate: treat the new thread as the live workspace;
   do not keep piling work on the dead thread.
3. **Agent-initiated recovery thread** (if you must continue and the parent is
   wedged and runtime has not recovered yet):
   - Start a **NEW** self-contained root/topic in the same conversation with
     `newRoot=true` (see "Starting a NEW thread / topic").
   - First line plain language, e.g. "Continuing here — the previous thread got
     stuck mid-work."
   - One-sentence what you are continuing; no session keys, lock names, or
     `/reset` instructions for the human.
   - Carry forward only the needed goal/constraints (use inbound/history/Graph
     recovery if context is thin — still no MM API recipes).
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

## Proactive root-in-context pre-check

Before answering **any** message that sits in a thread, run this cheap check
(ported from `mattermost-comms` — same failure mode on Teams):

1. Inbound metadata has a thread/root id (reply-to / thread message id). If the
   message is a bare channel root with no thread, skip — nothing to recover.
2. Ask: **is the root post actually in my visible context?** Not "do I have
   *some* context" — specifically the message that opened this thread.
3. If the root is **not** plainly in context — or this is a **fresh /
   compacted / restarted** session, or `sessions_history` looks empty/stale
   (see below) — recover context **before** composing the answer.
4. Only skip recovery when you can affirmatively see the root and the thread
   is short enough that the full frame is already in context.

When in doubt, recover. One recovery beat beats three wrong replies.

### ⚠️ `sessions_history` is NOT the Teams thread

`sessions_history` reads OpenClaw's **session transcript**, not the Teams
conversation. A post that never entered the transcript is invisible even if
humans can see it in Teams. A session can also be seeded with a **stale or
aliased** early record that looks complete but is wrong.

Therefore:

- `sessions_history` returning rows does **not** prove context is intact.
- If the earliest transcript timestamp is wildly older than the current
  exchange, or the "first" message doesn't match the channel, treat it as
  context loss and recover from Teams/Graph (below) — don't bluff.

### How to recover context on Teams

1. **Use what the turn already has:** inbound metadata, quoted `ReplyTo*`,
   and the `historyLimit` window OpenClaw wrapped into the prompt.
2. **If Graph is configured** on this deployment (`ChannelMessage.Read.All` /
   chat read scopes + working Graph token path): fetch the channel/chat
   message and its replies for the thread root, then answer. Prefer the
   platform's supported Graph/tool path over inventing raw tokens in chat.
3. **If Graph is not configured** (common): say what you checked (recent
   history window / missing root), and ask for the missing pointer or a
   paste of the root — **after** attempting step 1. Do not claim full
   thread amnesia without checking the history window first.
4. Never paste a raw dump of the recovered thread back into the channel;
   use it as context and answer the actual question.

Unlike Mattermost hub, there is **no** generic "curl the whole thread" fallback
on every Teams gateway. Don't copy MM `/api/v4/posts/{root}/thread` recipes
here — they will not work.

## Starting a NEW thread / topic (self-contained root)

Omitting `replyTo` and `threadId` does **not** start a new topic from a
thread-bound session. The gateway still follows the stored conversation
reference.

Force one new **channel topic** for that send only. This is not a new 1:1:

```text
message(action=send, channel=msteams, target=conversation:<conversationId>, newRoot=true, message=…)
```

`newRoot=true` (boolean, or the string `"true"`) clears reply inject for that
send, including a stale `replyTo` or `threadId`, forces a top-level topic, and
strips `;messageid=` from the target. Leave it off for an ack or status in the
current thread.

**Receipt proof (required).** `ok:true` is not proof. The send result must show
empty parent fields: `replyToId=""`, `threadId=""`, and `root_id=""`. Those are
fields on the tool receipt, not a Mattermost posts API call. A non-empty parent
means the post stayed in the old thread.

A child that must post that topic is spawned with `sessions_spawn`
`channelPost=true`. That exposes `message` for that child only. A configured
deny of `message` still wins.

When you deliberately open a **new** thread or top-level topic (proactive
send, handoff, new workstream):

1. **Make the root post self-contained.** It is the only reliable carrier of
   context into the next session turn. Put the full brief (question, decision,
   links, what you want next) — not a one-liner. Assume the next turn in that
   thread may start from nothing but this post.
2. Proactive sends need a stored conversation reference (`serviceUrl`). After
   cloud/URL changes, require a fresh inbound message before proactive traffic.
3. Do **not** rely on `sessions_send` into a thread session key to "seed"
   context — thread session targeting is rejected for inter-agent coordination
   (same OpenClaw gap as Mattermost). The self-contained root is the bridge.
4. On the receiving side, if you land in a thread whose session looks
   empty/stale, run the root-in-context recovery above before replying.

## Mentions and activation

- Channel/group default is **mention-gated** (`requireMention: true` unless
  overridden). If the user didn't @mention the bot and policy requires it,
  the message may never reach you — don't invent phantom context.
- When you @mention a user back, use the platform mention mechanism the
  Teams plugin exposes — don't paste raw AAD object ids as if they were names.
- Allowlists use **stable AAD object IDs** (or access groups), not display
  names / UPNs. Never tell a human their access is based on a mutable name.

### Ambient listening (`requireMention: false`) — ownership split

This skill owns **how you write once a message arrives**. It does **not** own
enabling ambient channel listening. Three separate gates:

1. **Teams RSC delivery** (`ChannelMessage.Read.Group` on the installed app) —
   hub / Teams admin. Without this, unmentioned top-level messages never hit
   the webhook.
2. **OpenClaw per-channel exception** — spoke **admin** agent only, via
   the `spoke-admin-provision` skill (per-channel `channel` request; there is no `scripts/msteams-set-mention-policy.sh` in this repository).
   Fleet default stays `requireMention: true`; ambient is channel allowlist,
   not a global flip. Do **not** raw-edit `channels.msteams`.
3. **Lurk posture** — even after 1+2, group prompts may still stay silent
   unless the room policy says to answer unmentioned traffic when helpful.

Persona / non-admin agents: if someone asks to "turn off require mention,"
escalate to the spoke admin agent (or hub for RSC). The dedicated ambient-listening runbook is not in this repository. Use `spoke-admin-provision` and `docs/plan/msteams-bots-plan.md`.

## Human deliverables: link, never a filesystem path (+ long → memo)

**Fleet contract:** AGENTS marker `human-delivery`. The file `docs/human-delivery-contract.md` is not in this repository.

Same rule as Mattermost: **humans cannot open agent filesystem paths.**

> Anything a human must read, download, or keep → **Google Shared Drive** or tenant
> **SharePoint** + openable **sharing** link in chat. Never hand
> `/home/node/.openclaw/workspace/report.md` (or any local path) as the deliverable.

### Long replies → memo (mandatory)

If the answer would **span multiple thread messages** or is a multi-section
report/plan/review/matrix/runbook:

1. Write a **memo** (Google Doc/Sheet or SharePoint page/doc).
2. Post **one short** Teams message + link (no novel paste; no multi-post dump).
3. Wide tables always go to Doc/Sheet — Teams cannot render markdown tables.

### Details
- **Short/inline content stays in chat.** Don't make a Doc for a three-line answer.
- Use a Doc when the content is long, structured, meant to be reviewed/kept,
  multi-message, or you'd otherwise paste a wall of text.
- Teams: always **sharing** links (`createLink` / Copy link) — never raw `Doc.aspx`
  / download URLs alone.
- Verify the intended reader can open the link before posting.

## Attachments and media

- **DM inbound images/files** — supported via bot file APIs. Prefer DM for
  ad-hoc screenshots if channel Graph is off.
- **Channel/group inbound** — needs Graph + SharePoint path; webhook often has
  HTML stub only.
- **Read Office attachments in the thread with `teams_read_attachment`.** A
  Word (.docx) — or Excel, PowerPoint, or other Office file — attached in the
  conversation is read **in this turn** by calling `teams_read_attachment`.
  Do **not** ask the person to re-send it as a PDF, re-attach it elsewhere, or
  paste its contents. The attachment is already readable; read it.
  - If `teams_read_attachment` returns **drive ids instead of text** (a
    SharePoint drive-item reference rather than extracted content), call
    `sharepoint_get_doc` with those ids and read the document that way.
  - This is a Microsoft-identity read on the calling turn (see the hard rule
    above) — call the tool yourself; do not hand it off.
  - If neither tool is in this turn's list, say so plainly in one sentence.
    Still do not ask for a PDF.
- **Outbound channel file** — needs `sharePointSiteId` + Graph; use `message`
  action `upload-file` when available.
- Don't promise you "see" a channel image unless bytes were actually provided
  to the turn (or `image` tool received a real path).
- Outbound: keep screenshots small; prefer links to docs over multi-MB drops.
- `mediaAllowHosts` defaults to Microsoft/Teams domains — arbitrary external
  image hosts may be blocked.

## Channel etiquette

- Lurk unless @mentioned or clearly helpful under open policy.
- Concise replies; no report-generator tone in chat.
- Blank line between paragraphs. Multi-item status uses the status-update
  shape: short answer, then flat bullets or `**File** — status`, then one **Next**.
- No markdown tables (hard rule). No triple-backtick fences. Rich Text in the
  Teams UI does not unlock either shape on the bot text path.
- No multi-screen pastes — summarize + link.
- One delivery path per update (no double-post thread + root).
- Absolute https URLs only (Teams won't resolve agent-relative paths).
- Don't create new Teams channels for announcements.
- Avoid repeating information already visible in the thread.
- Quick acks are the one-line text receipt (`On it.`) in the same thread — not an
  emoji reaction (invisible on this path) and not "+1" / "got it" filler.
- AI-generated labeling may already be applied by the platform — don't wrap
  every message in performative "As an AI…" disclaimers.

## Targeting and identity

- Replies stay on the inbound conversation (DM vs channel vs group). Session
  keys look like:
  - DM: main session
  - Channel: `agent:<id>:msteams:channel:<conversationId>`
  - Group: `agent:<id>:msteams:group:<conversationId>`
- Prefer conversation/thread ids from inbound metadata over display names.
- `dangerouslyAllowNameMatching` is break-glass only — don't recommend it.
- **Resolve, don't guess.** Never claim a channel/conversation doesn't exist
  without checking inbound metadata and any local id registry first.

### ⚠️ Chat must use the persona bot identity — never admin/shared

**Hard rule (Teams twin of Mattermost persona-bot rule):** humans must see the
**speaking agent / persona bot**, not a shared admin or platform identity.

| Identity | Who appears in Teams | Allowed uses |
|---|---|---|
| Bound persona / agent bot for this session | That bot/persona | **All chat**: thread replies, text receipts, proactive status, completion updates |
| Shared admin / fleet-admin / provisioning app | Admin-looking actor | **Provisioning / platform only** — app install, RSC, policy helpers. **Never chat.** |

**Failure mode:** agent falls back to a shared admin bot "because it works" for
proactive sends → post lands as the wrong identity even though a persona authored
it. Humans correctly distrust that identity.

**Do this:**

1. Send chat through the **current agent session's bound Teams account** /
   OpenClaw `message` path for this persona — default for normal replies.
2. For proactive `message(action=send)`, pin `channel=msteams` and the **same
   agent/account binding** that owns the conversation. Do not swap to a hub
   shared bot, fleet-admin app, or another persona's credentials mid-turn.
3. If persona binding / conversation reference is missing, **fix the binding**
   (fresh inbound to re-seed `serviceUrl`, account overlay, agent route) —
   never "fall back" to an admin identity just to deliver text.
4. Do not paste raw app secrets, client secrets, or admin tokens into chat
   turns. Identity is account binding, not a secret dump.

This is behavior doctrine for agents. Bot registration, Graph app permissions,
and RSC remain deployment concerns (`docs/channels/msteams.md`,
`spoke-openclaw`).

**Hub note (a hub on Teams, PRD D9).** The hub has **one hub bot** for all its seats. That bot is the
seat's bound account, so the rule above is kept. Only `main` posts. A backplane seat's words carry
`**<persona>** (hub):`, the prefix the Control API uses when it relays a hub conversation reply. Reports go to
the ops channel in the hub's `HUB_CHAT_URL` link (see `hub-fleet-comms`). The alerts channel belongs to the Control API's
restart notices. Spokes never post as the hub bot, and the hub never posts as a spoke's bot.

### Conversation-id registry (MEMORY.md)

Keep a running note of Teams conversation ids you post to often — the Teams
twin of Mattermost's channel name→id registry:

```markdown
### MS Teams conversations
- ops-general → conversationId=<id>, teamId=<id>, replyStyle=thread
- exec-updates → conversationId=<id>, teamId=<id>
```

Store under the persona's `MEMORY.md`. OpenClaw 2026.10.35 retired `TOOLS.md` from bootstrap files. Use ids from inbound metadata or Graph;
do not invent name-based routing.

## Config (base-owned)

Threading (`replyStyle`), mention policy and account bindings are base-owned or set
through the Control API `channel` request; you cannot edit them from the pod. Report the
symptom and the conversation id to the tenant admin.

## Worked example (the failure that created this skill)

**Bad (what rendered broken in the canary spoke Teams):** pipe markdown table with
`| Agent | Owner | Role | Model |` header and `|---|` ruler — Teams showed a
single run-on line with literal pipes and `docs.t.|---|---||` garbage.

**Good:**

```text
Live gateway agents (from `agents.list`):

- `main` — the platform Agent · Tenant admin / Teams default · `litellm/grok-4.5`
- `registry-gm` — Isabella · Registry GM · `litellm/claude-opus-4-8`
- `reg-engineer` — Juan · Registry engineer · `litellm/claude-opus-4-8`
- `content-specialist` — Carmen · Content specialist · `litellm/claude-opus-4-8`
- `accountant` — Hector · Accounting · `litellm/claude-opus-4-8`
- `sss` — Maria · SSS reporting / sales lead · `litellm/claude-opus-4-8`
- `sss-engineer` — a hub specialist · SSS engineer · `litellm/claude-opus-4-8`
- `sss-marketing` — Rose · SSS marketing · `litellm/claude-opus-4-8`

Notes:
- Matches AGENTS.md legacy fleet roster.
- `agents_list` spawn allowlist only returns `main` here — expected.
- One Teams bot → traffic defaults to `main`; personas via `openclaw/<agentId>`.
```

## Verification

- No `|---|` or pipe-table syntax in outbound Teams messages
- No triple-backtick fences; short inline `code` or a Doc link
- Contrary tips that recommend pipe tables or fenced code were not followed
- Paragraphs are separated by a blank line
- Multi-item status uses the status-update shape: short answer, flat bullets
  or `**File** — status`, then one **Next**
- Tabular or complex structure uses bullets / field blocks / Doc or Sheet
  sharing link — not a pipe table
- One-line text receipt in the originating thread on inbound before / with the answer
  (never an emoji reaction; a bot reaction is invisible)
- Replies land in the originating thread when `replyStyle: thread`
- Completion updates stay in the requesting thread (no duplicate root)
- Proactive sends bind reply chain (`replyTo`/`replyToId` + `threadId` when
  dual fields exist) and pass post-send thread-placement verify
- No orphan top-level status/ack posts for work that had an originating thread
- Long runs show a working signal; heavy work runs in an isolated child session
- Microsoft-identity actions (Team, channel, SharePoint site or file, Outlook
  draft) stay on this turn; no child turn and no hub request when the tool is
  in the list; a missing tool is said plainly
- Chat posts use the persona/agent bot identity — never admin/shared identity
- New threads open with `newRoot=true` and a self-contained root brief
- That receipt shows `root_id=""`, `replyToId=""`, and `threadId=""`
- `newRoot` is not used for an in-thread ack or status, and does not open a 1:1
- Root-in-context checked before answering threaded messages
- Human-readable artifacts are https links, not local paths
- Long output is chunked or linked; no 413s
- Channel images not claimed readable without real bytes/Graph
- An attached Office file (Word or other) is read in-turn with
  `teams_read_attachment` — the requester is never asked to re-send it as a
  PDF; if the tool returns drive ids instead of text, `sharepoint_get_doc`
  is called with them
- No Mattermost `/api/v4/posts` / the channel admin token (not available to agents) / `root_id` curl recipes in
  Teams turns

## Pitfalls

- **Mattermost habits leak:** MM is more table-tolerant; Teams is not. If you
  co-pilot both channels, format per destination — never reuse an MM table
  blob on Teams. Also never paste MM REST (`/api/v4/posts`, `root_id`,
  the channel admin token (not available to agents)) into Teams recovery or proactive sends.
- **Contrary Teams formatting tips:** pipe tables and triple-backtick fences
  are still banned on the bot text path. Enabling Rich Text in the Teams UI
  does not change what this bot can send. Fold spacing, flat bullets, and
  bold labels from those tips; reject the table and fence shapes.
- **Wall of prose:** a multi-item update with no short-answer lead, no blank
  lines, and no single **Next** is a failed send. Rewrite to the status-update
  shape before posting.
- **Mobile is stricter than desktop** for lists and strikethrough — keep
  structure flat.
- **Adaptive Card `Table` / markdown-in-card** still fails on many mobile
  clients; bullets remain the portable default.
- **Wrong replyStyle** looks like a product bug; fix config, don't "try
  harder" with duplicate posts.
- **Proactive orphan roots** — bare conversation target or missing reply-chain
  bind; `ok:true` without placement verify. Bind + verify every time.
- **Omitting reply fields to start fresh** — a thread-bound session still
  follows the stored conversation. Pass `newRoot=true` and require empty
  `root_id`, `replyToId`, and `threadId` on the receipt.
- **Silent long runs** — heavy work on the chat session lock with no working
  signal. Isolate heavy jobs; keep parent thread to status + short answers.
- **Reacting instead of replying** — a bot emoji reaction is invisible on Teams, so
  the requester sees silence. The ack is the one-line text receipt in the thread; the
  slow answer after it follows the layout card (short answer first, one **Next**).
- **Admin/shared identity in chat** — provisioning bot posts as if it were the
  persona. Chat must use the bound persona/agent identity only.
- **Trusting sessions_history** as the Teams thread — it isn't; recover from
  inbound/history/Graph when the root is missing.
- **Amnesiac new threads** — root post not self-contained; next turn has no
  brief. Always pack the full context into the opening post.
- **Name-based allowlists** break when people rename accounts — IDs only.
- **Confusing OpenClaw `requireMention` with Teams delivery** — config false
  does nothing if RSC never pushes the activity. Prove webhook inbound first.
- **Global `requireMention: false`** — avoid; use per-channel exceptions via
  the admin helper. Global open interferes with human-to-human channels.
- **Seeded skill is read-only on spokes** — fix in `openclaw-seed`
  `skills/shared/msteams-comms`, not via in-pod edits.
- **Asking for a PDF re-send** — an Office attachment in the thread is
  readable via `teams_read_attachment`; requesting a PDF copy pushes the
  work back onto the human. Drive-ids output is the cue to call
  `sharepoint_get_doc`, not to ask for a different file format.

## Related

- `mattermost-comms` — MM twin (tables also discouraged there; still never
  on Teams). Portable patterns: ack receipts (Mattermost reacts; Teams says it in
  text), completion updates, root-in-
  context pre-check, sessions_history warning, self-contained new-thread root,
  one-delivery-path, Doc threshold, id registry, long-running session safety,
  proactive thread bind+verify, persona bot identity (Teams-mapped; no MM API).
- `session-concurrency-guardrails` — lock storms, silent threads, recovery ladder
- `spoke-admin-provision` — Teams ambient exceptions (per-channel `channel` request)
- Ambient listening runbook — not in this repository; see `docs/plan/msteams-bots-plan.md`
- OpenClaw docs: `docs/channels/msteams.md`
- MS Learn: Bot message formatting (no tables in text-only messages)
- `google-docs` / `google-drive` — human deliverables
- `create-global-skill` — how this skill is shipped fleet-wide

## Ops pitfall: green check but silent (2026-09-14)

If the bot shows **online / green check** in Teams but never replies:

1. This is often **JWT JWKS egress**, not "model down".
2. Check gateway logs for `jwt-validator` / `Failed to get signing key`.
3. teams-proxy access log `Microsoft-SkypeBotApi` **502**.
4. Fix class: platform egress allow `.botframework.com` + `smba.trafficmanager.net`,
   gateway `HTTPS_PROXY` + **`NODE_USE_ENV_PROXY=1`**, then retest.
5. Do not trust `channels.status` running alone — run
   `openclaw-diagnostics` / `msteams-functional-probe.sh`.

Deploy wiring: `spoke-openclaw` § MS Teams ambient bot channel; pack `msteams.json`.
