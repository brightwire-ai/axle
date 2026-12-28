// Verify liveness evidence, not prose promises to triage on a later pass.
const norm = (v) =>
  String(v || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-');
// biome-ignore lint/suspicious/noShadowRestrictedNames: name is existing; renaming is out of scope
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const done = /^(?:done|complete|completed|closed|cancelled)$/i;
export async function driverOutcome({
  row,
  card,
  cards,
  gateway,
  pool,
  slug,
  trusted,
  now,
  decider,
  excludedScopeTerms = [],
  questions = null,
  run = null,
  policy = null,
}) {
  const evidence = row.evidence;
  if (!evidence || typeof evidence.kind !== 'string') return 'outcome-evidence-missing';
  // Even intent must remain within the driver's a/b-only merge grant. This
  // completion check is additional accounting, never a merge permission gate.
  if (/\bmerge\w*\b/i.test(row.next_action) && /\bcore\b/i.test(row.next_action))
    return 'core-merge-intent-forbidden';
  if (evidence.kind === 'recent_card') {
    const age = now() - Date.parse(card.createdAt || '');
    return age >= 0 && age <= 30 * 60_000 ? null : 'card-is-not-new';
  }
  if (evidence.kind === 'external_hold') {
    const scope = [card.name, card._board?.name, card._board?.projectName].join(' ');
    return excludedScopeTerms.some(
      (term) => term.trim() && new RegExp(`(?:^|\\W)${escape(term)}(?:\\W|$)`, 'i').test(scope),
    )
      ? null
      : 'external-hold-not-excluded-scope';
  }
  if (evidence.kind === 'tracker') {
    const key = card.state?.card;
    const epic =
      /^EPIC\b/i.test(card.name || '') ||
      /^(?:EPIC)(?:$|[-_])/i.test(key || '') ||
      card.labels?.includes('epic');
    const children = cards.filter(
      (c) =>
        c.id !== card.id &&
        c._board?.id === card._board?.id &&
        !done.test(c.list || '') &&
        c.state?.parent &&
        c.state.parent === key,
    );
    return epic && children.length ? null : 'tracker-has-no-open-children';
  }
  if (evidence.kind === 'hygiene') {
    // The enabled schedule is checked by the caller against live policy.
    return evidence.job === 'pr-cleanup' && /PR.*clean.?up|pr-cleanup/i.test(card.name || '')
      ? null
      : 'hygiene-identity-unverified';
  }
  if (evidence.kind === 'directive') {
    if (!evidence.id || !pool) return 'active-directive-source-unavailable';
    try {
      const result = await pool.query(
        `SELECT id FROM directives WHERE id = $1 AND slug = $3
        AND type = 'run-subagent' AND params->>'cardId' = $2 AND status IN ('queued', 'dispatched')
        AND COALESCE(dispatched_at, created_at) + (params->>'timeoutSeconds')::integer * interval '1 second' > now()`,
        [String(evidence.id), String(card.id), slug],
      );
      return result.rows.length === 1 ? null : 'directive-not-live-for-this-card';
    } catch {
      return 'active-directive-source-unavailable';
    }
  }
  if (evidence.kind === 'runner') {
    if (!evidence.id || !pool) return 'active-runner-source-unavailable';
    try {
      const result = await pool.query(
        `SELECT id FROM runners WHERE id::text = $1 AND card_id = $2 AND slug = $3
        AND status IN ('queued', 'running') AND created_at + timeout_seconds * interval '1 second' > now()`,
        [String(evidence.id), String(card.id), slug],
      );
      return result.rows.length === 1 ? null : 'runner-not-live-for-this-card';
    } catch {
      return 'active-runner-source-unavailable';
    }
  }
  if (
    !['progress', 'question', 'question_intent'].includes(evidence.kind) ||
    typeof evidence.id !== 'string'
  )
    return 'outcome-evidence-invalid';
  let comments;
  try {
    comments = (
      await gateway('planka_list_comments', { cardId: String(card.id), all: true, limit: 200 })
    )?.comments;
  } catch {
    return 'card-evidence-unavailable';
  }
  if (!Array.isArray(comments)) return 'card-evidence-unavailable';
  const comment = comments.find((c) => String(c.id) === evidence.id);
  if (!comment || !trusted.has(norm(comment.by))) return 'outcome-comment-unverified';
  const text = comment.text || '';
  if (evidence.kind === 'question_intent') {
    if (!questions || !run) return 'controller-question-delivery-unavailable';
    return questions.evidence({ run, card, comment, policy });
  }
  if (evidence.kind === 'question') {
    // Reusing the actual saved question id avoids re-posting it every slot.
    // The responder must still reconcile its origin thread for an answer.
    return /^## (?:DECISION NEEDED|QUESTION|BLOCKED)\b/m.test(text) &&
      /\?/.test(text) &&
      decider &&
      new RegExp(`(?:^|\\W)${escape(decider)}(?:\\W|$)`, 'i').test(norm(text))
      ? null
      : 'specific-decider-question-missing';
  }
  const age = now() - Date.parse(comment.createdAt || '');
  return age >= 0 &&
    age <= 30 * 60_000 &&
    !/^## SWEEP\b/m.test(text) &&
    /^## (?:REPORT|REVIEW|DISPATCH|PROGRESS)\b/m.test(text) &&
    text.trim().length >= 40
    ? null
    : 'no-substantive-progress-in-30m';
}
