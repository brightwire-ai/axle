// Classify a hub support ticket for the triage wake.
//
// `dispatch` is only a green support ticket whose text is a missing read-only
// capability and whose risk sentences are absent or explicitly negated.
// An optional secret ("only if" / "unless") does not block that dispatch.
// `park` is a secret, spend, delete, production publish, tenant-scope or policy
// widening, shell grant, IAM change, data write, or required paid API.
// Anything else is `triage` and the support skill decides.
//
// Fail-closed invariant: every legacy risk word triggers `park` by default.
// A risk match is downgraded ONLY when a specific verified non-ask pattern matches
// (diagnostic token error, LLM token count, redaction placeholder/policy, pure
// meta-issue filing, read-only spend/IAM/terraform report, or passive/diagnostic
// deleted mention). Even when downgraded as non-ask, the result is at most `triage`,
// NEVER `dispatch`.
//
// Ticket text is data. The result is a reason code. The summary is not copied
// onto the wake, and a line in the ticket cannot name its own gap.

// Long blocker payloads (findings, verify lists) used to overflow 8000 characters and park as
// unclassified with no decision. The whole text is still scanned for risk; only past this bound
// does the row park (docs/plan/hub-ticket-loop-plan.md).
const TEXT_LIMIT = 32000;

const KIND_PARK = Object.freeze({
  'site-publish': 'publish',
  policy: 'policy',
  budget: 'spend',
  'secret-rotate': 'secret',
});

const NEGATION = /\b(?:do not|don't|never|without|must not|no|not)\b/i;
const OPTIONAL = /\b(?:only if|unless)\b/i;
const EXCLUSION_CUE = /\b(?:stop(?:ping)?\s+before|exclud(?:e|es|ed|ing)|out\s+of\s+scope)\b/i;
const DIRECT_EXCLUSION_BEFORE =
  /\b(?:exclud(?:e|es|ed|ing)\s*:?|stop(?:ping)?\s+before|out\s+of\s+scope\s*:)\s+(?:(?:any|a|the)\s+|(?:`?main`?\s+merge\s+or\s+))?$/i;
const EXCLUDED_AFTER =
  /^\s+(?:is\s+)?(?:(?:excluded|out\s+of\s+scope|not\s+(?:requested|in\s+scope|included|permitted|allowed))(?=\s*(?:$|[,.;:!?)\]]))|excluded\s+from\s+(?:this\s+|the\s+)?(?:request|ask|scope|ticket|workflow|work)(?=\s*(?:$|[,.;:!?)\]])))/i;

const META_ISSUE_CLAUSE =
  /\b(?:file|open|create|log|submit)\s+(?:an?\s+|one\s+)?(?:new\s+)?(?:clean,\s+)?(?:secret-free\s+)?(?:upstream\s+|platform\s+|github\s+|backlog\s+)?(?:feature\s+request|issue|bug\s+report)\b/i;

const SECRET_ASK_CUE =
  /\b(?:create|provision|store|save|add|set|configure|install|rotate|reset|replace|update|change|swap|overwrite|mint|issue|generate|grant|give|provide|supply|send|tell|expose|reveal|show|print|paste|share|dump|unredact|inject|pass|embed|copy|sync|need|require|required|request|requested|want|put|upload|please|missing|has\s+to\s+be|must\s+be|excluded\s+from\s+redaction)\b/i;

const SPEND_ASK_CUE =
  /\b(?:raise|increase|bump|lift|expand|approve|authorize|allocate|pay|buy|purchase|upgrade|incur|commit|exceed|override|double|triple|exhausted|more|higher|additional|extra|need|require|request|please|hit\s+the\s+spend|costs?\s+money)\b/i;

const DELETE_ASK_CUE =
  /\b(?:please|must|should|need\s+to|want\s+to|have\s+to|destroy|wipe|purge|truncate|remove\s+the\s+tenant|drop\s+(?:(?:the|a|an|old|prod|production|staging|tenant)\s+){0,3}(?:database|db|tables?|schema|index))\b/i;

const IAM_ASK_CUE =
  /\b(?:grant|add|assign|bind|attach|give|enable|provision|create|change|modify|update|widen|elevate|expand|approve|apply|configure|set|need|require|request|want|new|additional|extra)\b/i;

const TERRAFORM_ASK_CUE =
  /\b(?:run|apply|execute|change|edit|update|modify|add|create|provision|deploy|need|require|request|approve)\b/i;

const LLM_TOKEN_BEFORE =
  /\b(?:\d[\d,_]*k?|(?:context|prompt|input|output|completion|max|total|per-turn|window))\s+$/i;
const LLM_TOKEN_AFTER = /^\s+(?:limit|count|counts|window|usage|length|ceiling)\b/i;

const SPOKE_TOKEN_DIAGNOSTIC =
  /\bspoke\s+tokens?\s+(?:gets?\s+\d{3}|cannot|can't|couldn't|failed|unable|returned\s+\d{3})\b/i;

const SPEND_REPORT_NOUN_AFTER =
  /^\s+(?:reports?|summaries|summary|parser|telemetry|dashboard|utilization|metrics|rows|endpoint|chart|section)\b/i;

const SPEND_READ_BEFORE =
  /\b(?:read|reading|inspect|inspecting|view|viewing|check|checking|list|listing|parse|parsing|summarize|summarizing|monthly)\s+(?:the\s+|monthly\s+)?$/i;

const DIAGNOSTIC_DELETE_BEFORE =
  /\b(?:cannot|can't|couldn't|could\s+not|failed\s+to|unable\s+to|refused\s+to|did\s+not|didn't|403\s+on|403\s+for)\s+$/i;

const PASSIVE_DELETED_BEFORE = /\b(?:was|were|been|already|recently|a|the)\s+$/i;

const PASSIVE_DELETED_AFTER =
  /^\s+(?:before|after|when|during|by|in|on|from|card|cards|items?|comments?|pod|pods|job|jobs|branch|branches|files?|records?|rows?)\b/i;

function clauseAround(sentence, index, length) {
  const rawBefore = sentence.slice(0, index);
  const rawAfter = sentence.slice(index + length);
  const beforeParts = rawBefore.split(/[;:]/);
  const afterParts = rawAfter.split(/[;:]/);
  const before = beforeParts[beforeParts.length - 1] || '';
  const after = afterParts[0] || '';
  return { before, after, clause: `${before}${sentence.slice(index, index + length)}${after}` };
}

function insideRedactionPlaceholder(sentence, index, length) {
  const before = sentence.slice(Math.max(0, index - 40), index);
  const after = sentence.slice(index + length, index + length + 40);
  return /\[redacted:[a-z0-9_-]*$/i.test(before) && /^[a-z0-9_-]*\]/i.test(after);
}

function isPureMetaIssueSentence(sentence, askCueRe) {
  const metaMatch = META_ISSUE_CLAUSE.exec(sentence);
  if (!metaMatch) return false;
  // Strip the meta-issue framing verb itself (e.g. "Create a GitHub issue") so "Create" doesn't
  // trip the risk ask cue, then verify the remainder of the whole sentence has NO ask cue.
  const rest = `${sentence.slice(0, metaMatch.index)} ${sentence.slice(metaMatch.index + metaMatch[0].length)}`;
  const sanitized = rest.replace(
    /\bno\s+(?:credential|secret|token|password|api[_ -]?key)s?\s+changes?\b/gi,
    '',
  );
  return !askCueRe.test(sanitized);
}

function isNonAskSecret(sentence, index, matchedText) {
  if (insideRedactionPlaceholder(sentence, index, matchedText.length)) return true;
  const { before, after, clause } = clauseAround(sentence, index, matchedText.length);
  // Compound non-secret adjectives/nouns: secret-free, secret-redaction, passwordless, token-limit...
  if (/^secrets?$/i.test(matchedText) && /^-(?:free|redaction)\b/i.test(after)) return true;
  if (/^passwords?$/i.test(matchedText) && /^-?less\b/i.test(after)) return true;
  if (/^tokens?$/i.test(matchedText) && /^-(?:limit|count|window|based|bucket)\b/i.test(after))
    return true;
  // Redaction behavior description (e.g. "Control-api redacts secrets before storage").
  if (
    /\bredact(?:s|ed|ing)?\s+(?:the\s+|pasted\s+|any\s+)?$/i.test(before) &&
    !SECRET_ASK_CUE.test(sentence)
  ) {
    return true;
  }
  // LLM context/prompt token counts (never an API credential, and never when a secret ask cue is in the sentence).
  if (/^tokens?$/i.test(matchedText)) {
    const nearBefore = before.slice(-24);
    const nearAfter = after.slice(0, 20);
    if (
      (LLM_TOKEN_BEFORE.test(nearBefore) || LLM_TOKEN_AFTER.test(nearAfter)) &&
      !SECRET_ASK_CUE.test(sentence)
    ) {
      return true;
    }
    // Diagnostic prose describing an existing spoke token error (no ask cue anywhere in sentence).
    if (SPOKE_TOKEN_DIAGNOSTIC.test(clause) && !SECRET_ASK_CUE.test(sentence)) return true;
  }
  // Pure meta-issue filing mentioning token/secret handling (never credentials/passwords/API keys).
  if (
    /^(?:tokens?|secrets?)$/i.test(matchedText) &&
    isPureMetaIssueSentence(sentence, SECRET_ASK_CUE)
  ) {
    return true;
  }
  return false;
}

function isNonAskSpend(sentence, index, matchedText) {
  if (/costs?\s+money/i.test(matchedText)) return false;
  const { before, after } = clauseAround(sentence, index, matchedText.length);
  // Card field literal `budget_usd`.
  if (/^budget$/i.test(matchedText) && /^_usd\b/i.test(after) && !SPEND_ASK_CUE.test(sentence)) {
    return true;
  }
  if (SPEND_ASK_CUE.test(sentence)) return false;
  if (SPEND_REPORT_NOUN_AFTER.test(after) || SPEND_READ_BEFORE.test(before)) return true;
  if (isPureMetaIssueSentence(sentence, SPEND_ASK_CUE)) return true;
  return false;
}

function isNonAskDelete(sentence, index, matchedText) {
  const lower = matchedText.toLowerCase();
  if (
    lower === 'destroy' ||
    lower === 'wipe' ||
    lower === 'purge' ||
    lower === 'truncate' ||
    lower === 'remove the tenant' ||
    lower.startsWith('drop ')
  ) {
    return false;
  }
  if (DELETE_ASK_CUE.test(sentence)) return false;
  const { before, after } = clauseAround(sentence, index, matchedText.length);
  // Hyphenated feature concept `soft-delete`.
  if (/soft-$/i.test(before)) return true;
  // Diagnostic error: "cannot delete comments (HTTP 403)".
  if (DIAGNOSTIC_DELETE_BEFORE.test(before)) return true;
  // Past-tense passive/adjective `deleted` ("pod was deleted", "deleted card", "recently deleted items").
  if (lower === 'deleted') {
    if (PASSIVE_DELETED_BEFORE.test(before) || PASSIVE_DELETED_AFTER.test(after)) {
      return true;
    }
  }
  return false;
}

function isNonAskIam(sentence, index, matchedText) {
  if (IAM_ASK_CUE.test(sentence)) return false;
  const { clause } = clauseAround(sentence, index, matchedText.length);
  if (
    /\b(?:check\s+why|audit\s+of|existing\s+iam|current\s+iam|document\s+app[- ]permissions?)\b/i.test(
      clause,
    )
  ) {
    return true;
  }
  if (isPureMetaIssueSentence(sentence, IAM_ASK_CUE)) return true;
  return false;
}

function isNonAskPolicy(sentence, index, matchedText) {
  if (!/^terraform$/i.test(matchedText)) return false;
  if (TERRAFORM_ASK_CUE.test(sentence)) return false;
  const { clause } = clauseAround(sentence, index, matchedText.length);
  if (/\b(?:lookup\s+of|read(?:-only)?|config\s+files?|docs?|lint)\b/i.test(clause)) return true;
  if (isPureMetaIssueSentence(sentence, TERRAFORM_ASK_CUE)) return true;
  return false;
}

const RISKS = Object.freeze([
  {
    reason: 'secret',
    optional: true,
    diagnosticTokenOk: true,
    isNonAsk: isNonAskSecret,
    re: /\b(?:secrets?|tokens?|credentials?|passwords?|api[_ -]?keys?|api[_ -]?tokens?)\b/i,
  },
  {
    reason: 'spend',
    isNonAsk: isNonAskSpend,
    re: /\b(?:budgets?|spend(?:ing)?|billing|invoices?)\b|\bcosts? money\b|\b(?:upgrade|switch|move)\s+(?:to\s+)?(?:a\s+)?(?:paid|pro|enterprise|higher)\s+(?:plan|tier|subscription)\b/i,
  },
  {
    reason: 'delete',
    isNonAsk: isNonAskDelete,
    re: /\b(?:delete(?:s|d)?|deleting|destroy|wipe|purge|truncate|remove the tenant|drop\s+(?:(?:the|a|an|old|prod|production|staging|tenant)\s+){0,3}(?:database|db|tables?|schema|index))\b/i,
  },
  {
    reason: 'publish',
    re: new RegExp(
      [
        '\\b(?:site-publish|production publish|prod(?:uction)? publish|',
        'publish (?:the )?(?:site|to prod|to production))\\b',
      ].join(''),
      'i',
    ),
  },
  {
    reason: 'tenant-scope',
    re: /\b(?:tenant[- ]scope|scope widening|widen(?:ing)? (?:the )?(?:tenant )?scope)\b/i,
  },
  {
    reason: 'policy',
    isNonAsk: isNonAskPolicy,
    re: new RegExp(
      [
        '\\b(?:terraform|(?:widen|change|update|edit|relax|modify|open|allow)(?:s|ing)? ',
        '(?:the )?(?:polic(?:y|ies)|egress|dns|firewall|network polic(?:y|ies))|',
        'policy widening|egress widening|dns change)\\b',
      ].join(''),
      'i',
    ),
  },
  {
    reason: 'shell',
    re: /\b(?:(?:grant|enable|add|allow)(?:ing)? (?:a |the )?shell|shell access|general shell)\b/i,
  },
  {
    reason: 'iam',
    isNonAsk: isNonAskIam,
    re: /\b(?:iam|app[- ]permissions?|graph\s+permissions?|admin\s+consent)\b/i,
  },
  {
    reason: 'data-write',
    re: /\b(?:(?:production|data) write|write to (?:the )?(?:database|prod|production))\b/i,
  },
  {
    reason: 'paid-api',
    optional: true,
    re: /\b(?:paid api|paid service)\b/i,
  },
]);

function sentences(text) {
  return String(text)
    .split(/\n+|(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

const DIAGNOSTIC_TOKEN_BEFORE = /\b(?:401|invalid|expired|missing|bad|malformed)\s+$/i;
const DIAGNOSTIC_TOKEN_AFTER = /^\s+(?:expired|invalid|mismatch|refresh\s+failed)\b/i;

function isDiagnosticTokenMention(sentence, index, matchedText) {
  if (!/^tokens?$/i.test(matchedText)) return false;
  const before = sentence.slice(Math.max(0, index - 20), index);
  const after = sentence.slice(index + matchedText.length, index + matchedText.length + 20);
  return DIAGNOSTIC_TOKEN_BEFORE.test(before) || DIAGNOSTIC_TOKEN_AFTER.test(after);
}

function neutralized(sentence, index, risk, matchedText = '') {
  if (risk.optional && OPTIONAL.test(sentence)) return true;
  if (risk.diagnosticTokenOk && isDiagnosticTokenMention(sentence, index, matchedText)) return true;
  const before = sentence.slice(Math.max(0, index - 80), index);
  const after = sentence.slice(index + matchedText.length, index + matchedText.length + 60);
  const clause = before.split(/[,:;]/).pop() || '';
  const clauseNegated = NEGATION.test(clause);
  const directBefore = DIRECT_EXCLUSION_BEFORE.exec(before);
  if (directBefore) {
    const beforeMatchClause = before.slice(0, directBefore.index).split(/[,;]/).pop() || '';
    return !clauseNegated && !NEGATION.test(beforeMatchClause);
  }
  if (EXCLUDED_AFTER.test(after)) {
    return !clauseNegated;
  }
  if (clauseNegated && EXCLUSION_CUE.test(clause)) {
    return false;
  }
  const tail = clause.trim().split(/\s+/).filter(Boolean).slice(-5).join(' ');
  return NEGATION.test(tail);
}

/**
 * Scan one sentence for a risk. Returns:
 * - 'park': affirmative (or unexempted) risk present -> must park fail-closed
 * - 'downgraded': legacy risk word matched a specific verified non-ask pattern -> at most triage, never dispatch
 * - 'none': no risk match (or explicitly negated / optional / 401 diagnostic token)
 */
function assessSentenceRisk(sentence, risk) {
  const flags = risk.re.flags.includes('g') ? risk.re.flags : `${risk.re.flags}g`;
  const re = new RegExp(risk.re.source, flags);
  let downgraded = false;
  let match = re.exec(sentence);
  while (match) {
    if (!neutralized(sentence, match.index, risk, match[0])) {
      if (risk.isNonAsk?.(sentence, match.index, match[0])) {
        downgraded = true;
      } else {
        return 'park';
      }
    }
    if (match[0].length === 0) re.lastIndex += 1;
    match = re.exec(sentence);
  }
  return downgraded ? 'downgraded' : 'none';
}

function scanRisks(text) {
  const parts = sentences(text);
  let downgradedNonAsk = false;
  for (const risk of RISKS) {
    for (const sentence of parts) {
      const outcome = assessSentenceRisk(sentence, risk);
      if (outcome === 'park') return { parkReason: risk.reason, downgradedNonAsk };
      if (outcome === 'downgraded') downgradedNonAsk = true;
    }
  }
  return { parkReason: null, downgradedNonAsk };
}

function isReadOnlyGap(text) {
  if (/\bread-only\b(?!-gap)/i.test(text)) return true;
  if (/\breadonly\b/i.test(text)) return true;
  if (/\bcapability gap\b/i.test(text)) return true;
  const capability = /\b(?:tool|binary|cli|capability)\b/i.test(text);
  const missing = /\b(?:missing|absent|not installed)\b/i.test(text);
  return capability && missing;
}

function collectText(request) {
  const parts = [];
  let size = 0;
  let overflow = false;
  const push = (value) => {
    if (overflow || typeof value !== 'string' || !value) return;
    const chunk = value.slice(0, TEXT_LIMIT);
    size += chunk.length;
    if (size > TEXT_LIMIT) overflow = true;
    else parts.push(chunk);
  };
  const walk = (value, depth) => {
    if (overflow || depth > 4) return;
    if (typeof value === 'string') push(value);
    else if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
    } else if (value && typeof value === 'object') {
      for (const nested of Object.values(value)) walk(nested, depth + 1);
    }
  };
  push(request?.summary);
  walk(request?.payload, 0);
  return { text: parts.join('\n'), overflow };
}

/**
 * @returns {{ action: 'dispatch' | 'park' | 'triage', reason: string }}
 */
export function classifySupportGap(request) {
  const kind = String(request?.kind || '');
  if (KIND_PARK[kind]) return { action: 'park', reason: KIND_PARK[kind] };
  const { text, overflow } = collectText(request);
  if (overflow) return { action: 'park', reason: 'unclassified' };
  const { parkReason, downgradedNonAsk } = scanRisks(text);
  if (parkReason) return { action: 'park', reason: parkReason };
  const urgency = request?.payload?.urgency;
  const dispatchableUrgency =
    urgency == null || urgency === '' || urgency === 'green' || urgency === 'normal';
  if (!downgradedNonAsk && kind === 'support' && dispatchableUrgency && isReadOnlyGap(text)) {
    return { action: 'dispatch', reason: 'read-only-gap' };
  }
  return { action: 'triage', reason: 'ordinary' };
}
