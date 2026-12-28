// Unit 8: cross-responder inventory, never a grant of mutation authority.
const identity = (value) =>
  String(value || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-');

// Planka increments commentsTotal in a separate write after comment creation.
// Observed production deltas are 2–6 ms. This is deliberately not a general
// "last comment authored the card" rule: require the full counter, trusted
// identity, an unedited newest comment and a stable second full-card snapshot.
export const COMMENT_COUNTER_TOUCH_MS = 10;
const canonical = (value) =>
  value && typeof value === 'object'
    ? Array.isArray(value)
      ? value.map(canonical)
      : Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, canonical(value[k])]),
        )
    : value;

export function commentCounterTouch(card, comments, actions, trusted) {
  if (
    !Number.isInteger(card.commentsTotal) ||
    card.commentsTotal < 1 ||
    card.commentsTotal !== comments.length
  )
    return null;
  if (comments.some((c) => !Number.isFinite(Date.parse(c.createdAt || '')))) return null;
  const latest = comments.reduce((a, b) =>
    Date.parse(a.createdAt) >= Date.parse(b.createdAt) ? a : b,
  );
  if (!latest.id || !latest.userId || !trusted.has(identity(latest.by))) return null;
  if (latest.updatedAt && Date.parse(latest.updatedAt) !== Date.parse(latest.createdAt))
    return null;
  const at = Date.parse(latest.createdAt);
  const deltaMs = Date.parse(card.updatedAt || '') - at;
  if (deltaMs < 0 || deltaMs > COMMENT_COUNTER_TOUCH_MS || !Number.isFinite(deltaMs)) return null;
  if (
    actions.some(
      (a) => !Number.isFinite(Date.parse(a.timestamp || '')) || Date.parse(a.timestamp) > at,
    )
  )
    return null;
  return {
    kind: 'comment-counter-touch',
    commentId: String(latest.id),
    actor: latest.by,
    userId: latest.userId,
    commentAt: latest.createdAt,
    cardRevision: card.updatedAt,
    deltaMs,
    windowMs: COMMENT_COUNTER_TOUCH_MS,
  };
}

// Planka stamps a card revision and its moveCard/updateCard activity (or the
// cardUpdate webhook item) in separate writes a few milliseconds apart. The
// observed offset is 14 ms. The window stays far below the gap between two
// separate edits, and a skewed receipt must be the only edit it can describe.
export const REVISION_ACTION_SKEW_MS = 50;
const SKEW_ACTION_TYPES = ['moveCard', 'updateCard'];
const CARD_HOOK_EVENTS = ['cardCreate', 'cardUpdate'];
const instant = (value) => Date.parse(value || '');
// Two receipts name one person only when every identifier both carry agrees
// and they share at least one. Anything less is treated as a conflict.
const samePerson = (a, b) => {
  const keys = ['id', 'name'].filter((k) => a[k] && b[k]);
  return keys.length > 0 && keys.every((k) => a[k] === b[k]);
};

// Returns the receipt that attributes the current card revision, or null.
// Exact matches keep the original rule. A skewed match is attribution only:
// the caller still requires every editor after the anchor to be trusted.
export function revisionReceipt(card, actions, historyRows, since, comments = []) {
  const cardRevision = card.updatedAt || card.createdAt;
  const updated = instant(cardRevision);
  if (!Number.isFinite(updated) || !Number.isFinite(since) || updated <= since) return null;
  const receipt = (kind, source, actor, receiptAt, skew) => ({
    kind,
    source,
    actor: actor || null,
    receiptAt,
    cardRevision,
    deltaMs: instant(receiptAt) - updated,
    windowMs: skew ? REVISION_ACTION_SKEW_MS : 0,
    skew,
  });
  const exactAction = actions.find((a) => Date.parse(a.timestamp) === updated && a.actor);
  if (exactAction)
    return receipt('action-exact', 'activity', exactAction.actor, exactAction.timestamp, false);
  const exactHook = historyRows.find(
    (r) =>
      Date.parse(r.data.itemAt) === updated &&
      CARD_HOOK_EVENTS.includes(r.data.event) &&
      r.data.editor?.id &&
      identity(r.data.editor.username),
  );
  if (exactHook)
    return receipt(
      'hook-exact',
      'card',
      exactHook.data.editor.username,
      exactHook.data.itemAt,
      false,
    );

  const inWindow = (t) =>
    Number.isFinite(t) && t > since && Math.abs(t - updated) <= REVISION_ACTION_SKEW_MS;
  const candidates = [
    ...actions
      .filter(
        (a) => SKEW_ACTION_TYPES.includes(a.type) && a.actor && inWindow(instant(a.timestamp)),
      )
      .map((a) => ({
        ref: a,
        kind: 'action-skew',
        source: 'activity',
        actor: a.actor,
        at: a.timestamp,
        who: { id: a.userId ? String(a.userId) : '', name: identity(a.actor) },
      })),
    ...historyRows
      .filter(
        (r) =>
          CARD_HOOK_EVENTS.includes(r.data?.event) &&
          r.data.editor?.id &&
          inWindow(instant(r.data.itemAt)),
      )
      .map((r) => ({
        ref: r,
        kind: 'hook-skew',
        source: 'card',
        actor: r.data.editor.username,
        at: r.data.itemAt,
        who: { id: String(r.data.editor.id), name: identity(r.data.editor.username) },
      })),
  ];
  if (!candidates.length) return null;
  // Every receipt in the skew window must carry a usable actor identity.
  if (candidates.some((c) => !identity(c.actor))) return null;
  // More than one distinct actor or editor in the window: nobody is attributed.
  if (candidates.some((a, i) => candidates.slice(i + 1).some((b) => !samePerson(a.who, b.who))))
    return null;
  // Actions are preferred over webhook rows; within a source the nearest wins.
  const distance = (c) => Math.abs(instant(c.at) - updated);
  const pick = candidates.reduce((best, c) =>
    (best.kind === 'action-skew') === (c.kind === 'action-skew')
      ? distance(c) < distance(best)
        ? c
        : best
      : c.kind === 'action-skew'
        ? c
        : best,
  );
  // Any other write strictly between the receipt and the revision means the
  // receipt may describe an older or newer edit. Unparseable times fail closed.
  const at = instant(pick.at);
  const [lo, hi] = [Math.min(at, updated), Math.max(at, updated)];
  const others = [
    ...actions.filter((a) => a !== pick.ref).map((a) => instant(a.timestamp)),
    ...historyRows.filter((r) => r !== pick.ref).map((r) => instant(r.data?.itemAt)),
    ...comments.flatMap((c) => [
      instant(c.createdAt),
      ...(c.updatedAt && instant(c.updatedAt) !== instant(c.createdAt)
        ? [instant(c.updatedAt)]
        : []),
    ]),
  ];
  if (others.some((t) => !Number.isFinite(t) || (t > lo && t < hi))) return null;
  return receipt(pick.kind, pick.source, pick.actor, pick.at, true);
}

export class CardEventVisibility {
  constructor({ pool, gateway, policy, slug = 'hub', agents = [], now = Date.now }) {
    Object.assign(this, { pool, gateway, policy, slug, agents, now });
  }

  async read({ cardId, decisionAnchor }) {
    const out = {
      cardId,
      observedAt: new Date(this.now()).toISOString(),
      visibility: 'unknown',
      sources: [],
      events: [],
      editors: [],
      provenance: 'insufficient',
      reasons: [],
    };
    // Fetch full history, never the default limited public mention-queue view.
    let comments, card, activity;
    try {
      [comments, card, activity] = await Promise.all([
        this.gateway('planka_list_comments', { cardId, all: true }),
        this.gateway('planka_get_card', { cardId }),
        this.gateway('planka_list_card_actions', { cardId }),
      ]);
    } catch {
      out.reasons.push('card-history-unavailable');
      return out;
    }
    const rows = comments?.comments;
    if (
      !Array.isArray(rows) ||
      comments.complete !== true ||
      activity?.complete !== true ||
      !Array.isArray(activity?.actions) ||
      !card?.item
    ) {
      out.reasons.push('card-history-invalid');
      return out;
    }
    const anchor = rows.find((c) => String(c.id) === decisionAnchor);
    const at =
      anchor?.createdAt ||
      (/^\d{4}-\d{2}-\d{2}T/.test(decisionAnchor || '') ? decisionAnchor : null);
    const since = Date.parse(at || '');
    // A timestamp must be inside this card's lifetime, not a future/fictional anchor.
    if (
      !Number.isFinite(since) ||
      !Number.isFinite(Date.parse(card.item.createdAt)) ||
      since < Date.parse(card.item.createdAt) ||
      since > this.now()
    ) {
      out.reasons.push('decision-anchor-unresolved');
      return out;
    }
    out.cardRevision = card.item.updatedAt || card.item.createdAt;
    out.decisionAnchor = { id: anchor?.id || null, timestamp: new Date(since).toISOString() };
    try {
      // One SQL statement has one MVCC snapshot. No responder filters, paging or LIMIT:
      // all active queue rows and all queued/dispatched card directives are enumerated.
      const result = await this.pool.query(
        `
        SELECT 'mention_queue' AS source, post_id AS id, status,
               caps->'eventIds' AS "eventIds", responder
          FROM mention_queue WHERE status <> 'handled' AND caps->>'cardId' = $1
        UNION ALL
        SELECT 'directives' AS source, id::text, status, NULL AS "eventIds", params->>'agent' AS responder
          FROM directives WHERE slug = $2 AND type IN ('run-turn', 'run-subagent')
            AND status IN ('queued', 'dispatched') AND (params->>'cardId' = $1 OR ticket = $1)
      `,
        [cardId, this.slug],
      );
      out.events = result.rows.flatMap((r) =>
        [...new Set([r.id, ...(Array.isArray(r.eventIds) ? r.eventIds : [])])].map((id) => ({
          id,
          source: r.source,
          status: r.status,
          responder: r.responder || null,
        })),
      );
      out.sources = ['mention_queue', 'directives'];
      out.visibility = 'complete'; // An explicitly enumerated cross-source empty union is valid.
    } catch {
      out.reasons.push('cross-responder-source-unavailable');
    }
    try {
      const policy = await this.policy.current();
      const trusted = new Set(
        [policy?.handles?.hub_admin, ...this.agents].filter(Boolean).map(identity),
      );
      if (!policy?.handles?.hub_admin) throw new Error('policy unavailable');
      // Comments alone cannot prove description edit provenance. Authenticated Planka
      // cardUpdate deliveries record the real editor, without persisting card text.
      const history = await this.pool.query(
        `SELECT data FROM audit_events
        WHERE slug = $1 AND event = 'hook.planka.received' AND subject = $2
          AND data->>'event' IN ('cardCreate', 'cardUpdate', 'commentCreate', 'commentUpdate', 'cardCommentCreate')
          AND (data->>'itemAt')::timestamptz >= $3::timestamptz ORDER BY ts`,
        [this.slug, cardId, new Date(since).toISOString()],
      );
      out.editors = [
        ...activity.actions
          .filter((a) => Date.parse(a.timestamp) > since)
          .map((a) => ({ ...a, source: 'activity' })),
        ...rows
          .filter((c) => Date.parse(c.updatedAt || c.createdAt) > since)
          .map((c) => ({
            actor: c.by,
            userId: c.userId,
            timestamp: c.updatedAt || c.createdAt,
            source: 'comment',
          })),
        ...history.rows.map((r) => ({
          actor: r.data.editor?.username,
          userId: r.data.editor?.id,
          timestamp: r.data.itemAt,
          source: 'card',
        })),
      ];
      const updated = Date.parse(card.item.updatedAt || card.item.createdAt);
      // Unattributed content updates remain insufficient. Recognize only the narrow
      // separate-write comment counter touch below; board membership is not authorship.
      const commentsCovered = rows.every(
        (c) =>
          !c.updatedAt ||
          Date.parse(c.updatedAt) <= Date.parse(c.createdAt) ||
          Date.parse(c.updatedAt) <= since ||
          history.rows.some(
            (r) =>
              Date.parse(r.data.itemAt) === Date.parse(c.updatedAt) &&
              r.data.itemId === String(c.id) &&
              r.data.event === 'commentUpdate' &&
              r.data.editor?.id,
          ),
      );
      let revisionCovered =
        updated <= since ||
        activity.actions.some((a) => Date.parse(a.timestamp) === updated && a.actor) ||
        history.rows.some(
          (r) =>
            Date.parse(r.data.itemAt) === updated &&
            ['cardCreate', 'cardUpdate'].includes(r.data.event) &&
            r.data.editor?.id,
        );
      if (!revisionCovered) {
        // The exact rules above did not match: accept one unambiguous receipt
        // within the skew window. It carries no card text.
        const found = revisionReceipt(card.item, activity.actions, history.rows, since, rows);
        if (found?.skew) {
          const { skew: _skew, ...attribution } = found;
          out.revisionAttribution = attribution;
          revisionCovered = true;
        }
      }
      if (commentsCovered && !revisionCovered) {
        const touch = commentCounterTouch(card.item, rows, activity.actions, trusted);
        if (touch) {
          const after = await this.gateway('planka_get_card', { cardId });
          // Any concurrent field/counter/revision change invalidates the attribution.
          if (JSON.stringify(canonical(after?.item)) === JSON.stringify(canonical(card.item))) {
            out.revisionAttribution = { ...touch, snapshotStable: true };
            revisionCovered = true;
          } else out.reasons.push('card-changed-during-read');
        }
      }
      const covered = commentsCovered && revisionCovered;
      if (!covered) out.reasons.push('latest-card-edit-not-attributed');
      else
        out.provenance = out.editors.every((e) => e.actor && trusted.has(identity(e.actor)))
          ? 'authorized'
          : 'unauthorized';
    } catch {
      out.reasons.push('editor-history-unavailable');
    }
    return out;
  }
}
