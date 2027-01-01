# Durable asynchronous session replies

EC-ASYNC-REPLY, Planka 1900852907939464548. Pinned to OpenClaw 2026.9.5.

## Source audit

The npm tarball is the gateway's source of truth (gateway-image/Dockerfile).
`sessions-spawn-tool-*.mjs` contains `sessions-send-tool.ts`, `.a2a.ts`,
`sessions-announce-target.ts`, and `agent-step.ts` regions.

Ordinary specialists such as `agent:marketing:main` are **peers**, rather than
registered spawned children. For timeoutSeconds=0, the tool starts the target
with deliver=false/message_tool_only and launches a detached in-memory A2A
flow. It returns accepted/pending before that flow finishes. The A2A flow:

1. Observes the run, then does up to five ping-pong steps, also deliver=false.
2. Resolves its final announcement target from the **target specialist's**
   session, including its last delivery context. This is not the original user
   route. It runs an additional specialist announce turn and sends that text.
3. Returns without a requester notice for empty/control-token results, missing
   announce target, or empty/control-token announce replies. Exceptions and
   final send failures are logged, with no durable retry owner.

`run-wait-*.mjs` proves that the 30-second async observation interval is **not**
a completion cutoff: untilTerminal loops through ordinary pending/timeouts.
It also combines the gateway restart/drain signal with the current work scope.
The peer flow has no persistent record to resume after process death. Error
notifications call runAgentStep on the requester with deliver=false, so that
alone does not establish that a channel notice reached the user.

Ending the requester turn alone does not cancel the detached flow. It does
leave a new requester step responsible for forwarding output, and peer reply
steps permit silence. This is a routing/durability gap, not evidence that all
late completions are cancelled. Spawned-child registry delivery (and its
settle-backoff patch) is a separate path and remains unchanged.

`queue-*.mjs` and `drain-*.mjs` implement channel follow-up collect batching.
The cap can drop old/new entries or summarize them; a batch is not an
individual completion receipt. There is no evidence that collect itself
caused the reported loss. Both the old sessions_send agent RPC and the new
durable dispatcher use agent runs, not channel follow-up collect admission.
Lane contention delays those runs. The new path retains one record per
handoff independently of collect, with deadlines including lane wait time.

## Change and recovery contract

Only cross-agent **peer** sends with timeoutSeconds=0 and ordinary/followup
mode change. Access checks still precede admission. Exact-incarnation grants,
steering, notify, resume, same-agent sends and registered child flows retain
their upstream semantics.

Before acceptance, the tool snapshots the original requester session identity
and canonical channel/account/target/thread context and inserts a permanent
native session-delivery queue record. No external route means a tool error
before dispatch; explicitly internal/webchat requests use the private session.
No specialist destination is used as a fallback.

Native queue startup recovery and scheduling own delivery. A dispatch claim is
committed before invoking the specialist. Subsequent drains observe its stable
run identity without replaying side effects. Success creates an insert-only
deterministic main-relay successor before the watcher is acknowledged. Target
failure, terminal timeout, silent/empty output or a 30-minute deadline creates
a failure notice. A crash between claim and actual dispatch can therefore
produce a failure notice rather than repeat a potentially committed task.

The successor starts a new main turn with automatic channel delivery disabled;
the host forwards its terminal result to the frozen original route. If main
fails, returns a silent token or exceeds five minutes, the saved result/notice
is used. Private fallbacks append idempotently to the original session.
External forwarding uses the existing gateway recovery-notice outbound queue
with a deterministic delivery intent, preserving threading and durable send
receipts. Requester session replacement never sends work into its replacement.

Outbound completion receipts for these handoffs are permanent. Recovery reads
the native prepared-outbound owner: completed means settle without another send;
pending/suppressed without a receipt means retain custody. A terminal failed
outbound attempt triggers a distinct deterministic failure notice instead of
replaying a potentially delivered result. Failure of that notice retains custody
for repair. The generic recovery-notice retention default is unchanged for its
other callers.

Channel/transport/state failures defer and retain custody instead of exhausting
five retries into a silent dead letter. A permanently unusable external channel
cannot be made reachable by this patch: that record remains queued, with
explicit gateway warnings, for operator repair. A private webchat handoff whose
requester session is gone stays queued until its deadline, so a session that
returns can still take the result. Once that deadline has passed, or the
deadline is missing, the drain marks the native session-delivery row
moved-to-failed, emits one warning with the reason, and throws the native
dead-letter error so recovery settles the row as failed. It does not retry.
No claim of exactly-once remote receipt is possible after an ambiguous provider
send; the native outbound queue's reconciliation/idempotency rules apply.

## Verification

`node --test async-session-reply.test.mjs` covers terminal, silent, restart,
claim/admission ambiguity, lane-wait, relay fallback, original-route preservation,
session replacement, persistent channel failure, and private-session dead-letter
paths. A gone webchat requester defers before its deadline and dead-letters once
afterward. Channel routes keep custody past that deadline. A channel-session
fixture records that a persisted channel row is keyed by the canonical
agent-prefixed key. When the admission snapshot omits that key, admission
re-reads the requester through the native worker reader and still fails closed
when that read finds no session entry.

With `OPENCLAW_DIST` pointing at the pinned package, `upstream.test.mjs` applies
the patch twice, validates imports/syntax, executes the actual admission block,
and exercises the native serializer/inflater across a real SQLite close/reopen.
The build applies all enabled patches together and verifies runtime markers.
Live acceptance must additionally show main calling sessions_send with zero
timeout, ending its first turn, and receiving/relaying marketing's completion
in a fresh private session on the serving GKE spoke.
