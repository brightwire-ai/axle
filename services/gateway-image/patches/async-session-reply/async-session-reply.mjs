// Durable sessions_send peer handoffs. Storage, scheduling and ownership belong
// to the native session delivery queue; no process-local completion promises.
export const marker = 'axle_async_session_reply_v1';
export const targetBudgetMs = 30 * 60_000;
export const relayBudgetMs = 5 * 60_000;
export const privateRequesterExhaustedReason =
  'Private requester session no longer exists past the handoff deadline';
const retryMs = 5_000;

// A missing or non-finite deadline is already exhausted: retrying it can never end.
function deadlineExhausted(record, now) {
  const deadline = record?.deadline;
  return typeof deadline !== 'number' || !Number.isFinite(deadline) || now >= deadline;
}

export function requesterSessionEntry(session) {
  if (!session || typeof session !== 'object') return undefined;
  const { canonicalKey, store } = session;
  // OpenClaw 2026.10.35 readRequester returns { canonicalKey, store: { [canonicalKey]: entry } }
  // without a top-level .entry. Never substitute a non-canonical key or stale .entry when store is present.
  if (store && typeof store === 'object') {
    if (typeof canonicalKey === 'string' && Object.hasOwn(store, canonicalKey)) {
      return store[canonicalKey];
    }
    return undefined;
  }
  return session.entry;
}

function sessionIdOf(entry) {
  const id = entry?.sessionId;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

// Admission may re-read the requester through the native worker reader when
// the snapshot has no sessionId. Use that entry only for the same canonical
// key, and only when sessionId is a non-empty string.
export function resolveRequesterEntry(snapshotEntry, loaded, canonicalKey) {
  if (sessionIdOf(snapshotEntry)) return snapshotEntry;
  if (!loaded || typeof loaded !== 'object') return undefined;
  if (typeof canonicalKey !== 'string' || !canonicalKey) return undefined;
  if (typeof loaded.canonicalKey === 'string' && loaded.canonicalKey !== canonicalKey)
    return undefined;
  return sessionIdOf(loaded.entry) ? loaded.entry : undefined;
}

export function requesterRoute(origin, channel, stored) {
  const currentChannel = origin?.turnSourceChannel ?? channel;
  if (origin?.turnSourceLocal || currentChannel === 'webchat' || currentChannel === 'internal')
    return { channel: 'webchat' };
  if (origin?.turnSourceTo)
    return {
      channel: currentChannel,
      to: origin.turnSourceTo,
      accountId: origin.turnSourceAccountId,
      threadId: origin.turnSourceThreadId,
    };
  // An admitted turn with missing destination must not borrow a later user's
  // persisted last-route. Only non-turn callers may use a stored route.
  return origin ? undefined : stored;
}

export function visible(text) {
  const value = text?.trim();
  const normalized = value?.replace(/^\p{P}+|\p{P}+$/gu, '').trim();
  return value && !/^(ANNOUNCE_SKIP|REPLY_SKIP|NO_REPLY|HEARTBEAT_OK)(?:\s+\1)*$/i.test(normalized)
    ? value
    : undefined;
}

export function makeHandoff(p, now = Date.now()) {
  if (!p.requesterSessionId)
    throw new Error(
      'Async handoff requires an existing requester session (no session entry for the requester canonical key)',
    );
  if (!p.route?.channel || (p.route.channel !== 'webchat' && !p.route.to)) {
    throw new Error(
      'Async handoff has no original requester delivery target; nothing was dispatched',
    );
  }
  return {
    kind: 'agentTurn',
    sessionKey: p.requesterSessionKey,
    message: p.sendParams.message,
    messageId: p.runId,
    idempotencyKey: `axle-async:${p.runId}:target`,
    completionRetention: 'permanent',
    maxRetries: 2_147_483_647,
    route: p.route,
    axleAsyncReply: {
      version: 1,
      stage: 'target',
      runId: p.runId,
      requesterAgentId: p.requesterAgentId,
      requesterSessionId: p.requesterSessionId,
      targetSessionId: p.targetSessionId,
      deadline: now + targetBudgetMs,
      sendParams: p.sendParams,
    },
  };
}

function isPending(wait) {
  return (
    wait.status === 'pending' ||
    (wait.status === 'timeout' && !wait.endedAt && !wait.stopReason && !wait.livenessState)
  );
}

function notice(record, reason) {
  return `The specialist handoff (${record.runId}) could not complete: ${reason}. Please retry if you still need the work.`;
}

export async function forwardReply(entry, text, d) {
  let id = `${entry.idempotencyKey}:send`;
  let owner = await d.owner(id);
  if (owner?.namespace === 'prepared' && owner.status === 'completed') return;
  if (owner?.status === 'failed') {
    // A terminal/ambiguous outbound failure must not replay the result. Try a
    // distinct, deterministic failure notice if the channel becomes reachable.
    id += ':failure-notice';
    text = `I could not confirm channel delivery of the specialist result (${entry.axleAsyncReply.runId}). The result remains saved in the original session. Please retry or contact support if you still need it.`;
    owner = await d.owner(id);
    if (owner?.namespace === 'prepared' && owner.status === 'completed') return;
    if (owner?.status === 'failed')
      throw new Error('async handoff failure notice also failed; delivery retained');
  }
  try {
    const sent = await d.send({
      ...entry.route,
      text,
      idempotencyKey: id,
      completionRetention: 'permanent',
    });
    if (!sent.suppressed) return;
  } catch (error) {
    // A send acknowledgement can be lost after the permanent receipt commits.
    const receipt = await d.owner(id);
    if (receipt?.namespace === 'prepared' && receipt.status === 'completed') return;
    throw error;
  }
  const receipt = await d.owner(id);
  if (receipt?.namespace !== 'prepared' || receipt.status !== 'completed') {
    throw new Error('async handoff channel delivery unconfirmed; delivery retained');
  }
}

// One short observation per drain. Deferral does not consume the native retry
// budget. The queue re-arms after startup, lane contention and transient errors.
export async function processHandoff(entry, d) {
  const r = entry.axleAsyncReply;
  if (r?.version !== 1) return false;
  try {
    d.assertCurrent();
    const requesterCurrent = await d.sessionMatches(entry.sessionKey, r.requesterSessionId);
    let text;
    let wait;
    if (!requesterCurrent) {
      text = notice(r, 'the original requester session changed or disappeared');
    } else if (d.now() >= r.deadline) {
      text =
        r.stage === 'relay'
          ? entry.message
          : notice(r, 'the completion deadline expired (including queue time)');
    } else {
      const command =
        r.stage === 'target'
          ? r.sendParams
          : {
              agentId: r.requesterAgentId,
              sessionKey: entry.sessionKey,
              message: entry.message,
              deliver: false,
              channel: 'webchat',
              sourceReplyDeliveryMode: 'message_tool_only',
              disableMessageTool: true,
              inputProvenance: {
                kind: 'inter_session',
                sourceSessionKey: r.targetSessionKey,
                sourceTool: 'subagent_announce',
                sourceRole: 'subagent',
              },
              extraSystemPrompt:
                'Relay this completed specialist result or failure notice to the original requester now. This is a new turn after an asynchronous handoff. Do not use tools, suppress the reply, wait, poll, or send it back to the specialist.',
            };
      const runId = r.stage === 'target' ? r.runId : `${r.runId}:relay`;
      if (!entry.deliveryStartedAt) {
        if (
          r.stage === 'target' &&
          !(await d.sessionMatches(command.sessionKey, r.targetSessionId))
        ) {
          text = notice(r, 'the specialist session changed before dispatch');
        } else {
          // Claim before dispatch. A crash in this window is never permission
          // to repeat specialist side effects; observation/deadline yields a notice.
          await d.markStarted(entry);
          try {
            const admitted = await d.dispatch({ ...command, idempotencyKey: runId });
            if (admitted?.runId && admitted.runId !== runId)
              throw new Error('run identity changed');
          } catch {
            // Admission can have committed before a transport failure. Observe
            // the stable run identity instead of replaying the operation.
          }
        }
      }
      if (!text) {
        wait = await d.wait(runId);
        if (isPending(wait) || wait.retryableTransportError) return await d.defer(entry, retryMs);
        text = wait.status === 'ok' ? visible(wait.replyText) : undefined;
        if (!text)
          text =
            r.stage === 'relay'
              ? entry.message
              : notice(
                  r,
                  wait.status === 'ok'
                    ? 'the specialist returned no deliverable result'
                    : 'the specialist run failed or timed out',
                );
      }
    }
    if (r.stage === 'target' && requesterCurrent) {
      // Insert-only deterministic successor before acknowledging the watcher.
      // Crashing between these writes re-enqueues the same successor.
      const successor = {
        ...entry,
        id: undefined,
        enqueuedAt: undefined,
        retryCount: undefined,
        availableAt: undefined,
        deliveryStartedAt: undefined,
        message: text,
        messageId: `${r.runId}:relay`,
        idempotencyKey: `axle-async:${r.runId}:relay`,
        axleAsyncReply: {
          ...r,
          stage: 'relay',
          sendParams: undefined,
          targetSessionKey: r.sendParams.sessionKey,
          deadline: d.now() + relayBudgetMs,
        },
      };
      await d.enqueue(successor);
    } else {
      // The original route is frozen at admission. Never use the specialist's
      // last channel or the requester's subsequently changed delivery context.
      if (requesterCurrent && !visible(wait?.replyText)) await d.append(entry, text);
      if (entry.route.channel !== 'webchat') await d.send(entry, text);
      else if (!requesterCurrent) {
        // Keep custody until the deadline in case the private session returns.
        // After that, one visible dead letter replaces the 5s retry loop.
        // An external channel already used its frozen route; send failures still defer.
        if (!deadlineExhausted(r, d.now()))
          throw new Error('Private requester session no longer exists; delivery retained');
        entry.lastError = privateRequesterExhaustedReason;
        await d.settleAbandoned(entry);
        d.warn(entry, privateRequesterExhaustedReason);
        await d.deadLetter(entry, privateRequesterExhaustedReason);
        // deadLetter throws the native dead-letter error. A wiring that returns
        // would otherwise look like a successful delivery to the queue drain.
        throw Object.assign(new Error(privateRequesterExhaustedReason), {
          name: 'SessionDeliveryDeadLetteredError',
        });
      }
    }
    return true;
  } catch (error) {
    if (
      error?.name === 'SessionDeliveryDeferredError' ||
      error?.name === 'SessionDeliveryDeadLetteredError'
    )
      throw error;
    d.log(entry.id, error);
    // Transport, state, and external-channel failures keep durable custody.
    // The private-session dead letter rethrows above and is not deferred.
    return await d.defer(entry, retryMs);
  }
}
