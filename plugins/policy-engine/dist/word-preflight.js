"use strict";
// Opt-in preflight decisions for Word requests. Pure: no I/O, no clock, no
// randomness, inputs are never mutated and every returned object is new.
// Canonical logic lives in services/sidecar/src/word-request-preflight.js;
// this CommonJS copy is kept in lockstep and covered by a parity test.
//
// Two decisions live here:
//   - decideChannelReply: what a reply on a shared surface may be.
//   - checkDocxSavePreflight: whether a new DOCX save may proceed, and which
//     required fields are missing when it may not.
//
// The policy is off unless an administrator sets `enabled: true`. With the
// policy off both decisions reproduce the behavior without this module: the
// reply is delivered unchanged and the save is allowed.
//
// Diagnostic fields, reasons, and missing lists carry field names and fixed
// codes only. They never carry a field value, an invalid policy entry, a
// candidate reply, or any other request content.

const SAVE_FIELDS = Object.freeze([
  'workReference',
  'reviewer',
  'requester',
  'purpose',
  'audience',
  'destination',
]);

const DEFAULT_NEUTRAL_INSTRUCTION =
  'Please continue this request in a private chat with the assistant.';

const NEUTRAL_INSTRUCTION_MAX_LENGTH = 280;
const SURFACES = Object.freeze(['channel', 'group', 'direct']);

// Fixed diagnostic codes recorded in `invalid` for malformed
// requiredSaveFields inputs, so raw policy entries are never echoed.
const INVALID_UNKNOWN_FIELD = '<unknown-field>';
const INVALID_NON_STRING = '<non-string>';
const INVALID_NOT_A_LIST = '<not-a-list>';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function own(object, key) {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

const TLD_RE = /^(?:\p{L}{2,63}|xn--[a-z0-9-]{2,59})$/iu;
const ASCII_LABEL_RE = /^[a-z0-9-]+$/i;
const LABEL_EDGE_ALNUM_RE = /[\p{L}\p{N}]$/u;
const ASCII_ALNUM_END_RE = /[a-z0-9]$/i;
// Use /u (without /i) with \P{ASCII} so Unicode case-folding of ASCII letters
// (such as k/K -> U+212A and s/S -> U+017F) does not match \P{ASCII}.
const ASCII_TLD_PREFIX_RE =
  /^(?:[a-zA-Z]{2,63}|[xX][nN]--[a-zA-Z0-9-]{1,58}[a-zA-Z0-9])(?:$|\P{ASCII})/u;
const PUNYCODE_TLD_PREFIX_RE = /^[xX][nN]--[a-zA-Z0-9-]{1,58}[a-zA-Z0-9](?:$|-|\P{ASCII})/u;
const ASCII_LETTERS_TLD_RE = /^[a-z]{2,63}$/i;
const NON_ASCII_TLD_PREFIX_RE = /^(?=\p{L}*\P{ASCII})\p{L}{2,}(?:$|-)/u;
const EMBEDDED_ASCII_TLD_NON_ASCII_RE =
  /^(?:[a-zA-Z]{2,63}|[xX][nN]--[a-zA-Z0-9-]{1,58}[a-zA-Z0-9])\P{ASCII}/u;
const ASCII_HYPHEN_TLD_PREFIX_RE = /^([a-z]{2,63})-/i;
// Known limitation: the hyphen-suffix check (hasHyphenTldPrefix and
// hasEmbeddedAsciiTldPrefix) only treats the ASCII TLDs listed below (plus
// punycode and non-ASCII TLD prefixes) as domains. A bare domain with an
// unlisted ASCII TLD followed by a hyphen (for example `example.top-now`,
// `example.work-now`, `example.com.ninja-now`, `example。top-now`, or
// `example.cafe\u0301-now` after combining marks are stripped) is accepted.
// This is a deliberate trade-off to avoid rejecting ordinary hyphenated
// prose that follows a missing space after a full stop (such as
// `self-service.Thanks-all` or `self-service.Follow-up`).
const HYPHEN_ASCII_TLDS = new Set(
  (
    'ac ad ae af ag ai al am ao aq ar as at au aw ax az ' +
    'ba bb bd be bf bg bh bi bj bm bn bo br bs bt bv bw by bz ' +
    'ca cc cd cf cg ch ci ck cl cm cn co cr cu cv cw cx cy cz ' +
    'de dj dk dm do dz ec ee eg er es et eu fi fj fk fm fo fr ' +
    'ga gb gd ge gf gg gh gi gl gm gn gp gq gr gs gt gu gw gy ' +
    'hk hm hn hr ht hu id ie il im in io iq ir is it je jm jo jp ' +
    'ke kg kh ki km kn kp kr kw ky kz la lb lc li lk lr ls lt lu lv ly ' +
    'ma mc md me mg mh mk ml mm mn mo mp mq mr ms mt mu mv mw mx my mz ' +
    'na nc ne nf ng ni nl no np nr nu nz om pa pe pf pg ph pk pl pm pn pr ps pt pw py ' +
    'qa re ro rs ru rw sa sb sc sd se sg sh si sj sk sl sm sn so sr ss st su sv sx sy sz ' +
    'tc td tf tg th tj tk tl tm tn to tr tt tv tw tz ua ug uk us uy uz ' +
    'va vc ve vg vi vn vu wf ws ye yt za zm zw ' +
    'com org net edu gov mil int arpa biz info name pro mobi asia tel jobs coop aero museum travel xxx ' +
    'local corp internal intranet lan home test example invalid localhost localdomain private onion alt ' +
    'app dev cloud site online web xyz vip icu tech wiki blog shop store page link live news club space ' +
    'digital network agency email click world global media studio design finance bank inc llc ltd zip mov fyi'
  ).split(' '),
);
const URL_CHECK_STRIP_RE = /[\p{C}\p{Default_Ignorable_Code_Point}\p{M}]/gu;

function trimEdgeSeparators(value) {
  let start = 0;
  let end = value.length;
  while (
    start < end &&
    (value[start] === '.' || value[start] === '\u3002' || value[start] === '-')
  ) {
    start += 1;
  }
  while (
    end > start &&
    (value[end - 1] === '.' || value[end - 1] === '\u3002' || value[end - 1] === '-')
  ) {
    end -= 1;
  }
  return value.slice(start, end);
}

function isDomainLabel(label) {
  return label.length >= 1 && label.length <= 63 && !label.startsWith('-') && !label.endsWith('-');
}

function isAsciiLabel(label) {
  return ASCII_LABEL_RE.test(label);
}

function hasHyphenTldPrefix(label) {
  const dashIndex = label.indexOf('-');
  if (dashIndex <= 0) return false;
  if (PUNYCODE_TLD_PREFIX_RE.test(label)) return true;
  const prefix = label.slice(0, dashIndex);
  if (ASCII_LETTERS_TLD_RE.test(prefix)) {
    return HYPHEN_ASCII_TLDS.has(prefix.toLowerCase());
  }
  return NON_ASCII_TLD_PREFIX_RE.test(label);
}

function hasEmbeddedAsciiTldPrefix(right) {
  if (ASCII_TLD_PREFIX_RE.test(right)) return true;
  const match = ASCII_HYPHEN_TLD_PREFIX_RE.exec(right);
  return match !== null && HYPHEN_ASCII_TLDS.has(match[1].toLowerCase());
}

function isStrictDotTld(label) {
  return (
    TLD_RE.test(label) || ASCII_TLD_PREFIX_RE.test(label) || NON_ASCII_TLD_PREFIX_RE.test(label)
  );
}

function hasStrictDotDomain(text) {
  for (const token of text.split(/[^\p{L}\p{N}.-]+/u)) {
    if (!token.includes('.')) continue;
    for (const segment of token.split(/\.{2,}/)) {
      const trimmed = trimEdgeSeparators(segment);
      if (!trimmed.includes('.')) continue;
      const labels = trimmed.split('.');
      if (labels.length < 2) continue;
      let hasLeftLabel = false;
      let prevWasDomainEnd = false;
      for (let i = 0; i < labels.length; i += 1) {
        const label = labels[i];
        const isLast = i === labels.length - 1;
        if (
          hasLeftLabel &&
          (hasHyphenTldPrefix(label) || EMBEDDED_ASCII_TLD_NON_ASCII_RE.test(label))
        ) {
          return true;
        }
        if (prevWasDomainEnd && (!isDomainLabel(label) || label.length === 1)) {
          return true;
        }
        if (isLast && hasLeftLabel && isStrictDotTld(label)) {
          return true;
        }
        const usableAsLeft = LABEL_EDGE_ALNUM_RE.test(label) && !label.startsWith('-');
        prevWasDomainEnd = hasLeftLabel && isStrictDotTld(label);
        hasLeftLabel = usableAsLeft;
      }
    }
  }
  return false;
}

// Detect ideographic-dot domains embedded in unspaced CJK text when both sides
// of U+3002 are ASCII (e.g. `example。com` inside CJK text) or when the right
// side starts with a punycode TLD prefix. Single-sided embedded forms such as
// `<cjk>。<ascii><cjk>` or `<cjk><ascii>。<cjk>` are intentionally left to the
// standalone label check below because they are structurally indistinguishable
// from ordinary mixed-script CJK prose around an ideographic full stop.
function hasEmbeddedIdeographicDotDomain(trimmed) {
  const chunks = trimmed.split('\u3002');
  for (let i = 0; i < chunks.length - 1; i += 1) {
    const leftParts = chunks[i].split('.');
    const left = leftParts[leftParts.length - 1];
    const right = chunks[i + 1].split('.')[0];
    if (!LABEL_EDGE_ALNUM_RE.test(left)) continue;
    if (ASCII_ALNUM_END_RE.test(left) && hasEmbeddedAsciiTldPrefix(right)) {
      return true;
    }
    if (PUNYCODE_TLD_PREFIX_RE.test(right)) {
      return true;
    }
  }
  return false;
}

function hasIdeographicDotDomain(text) {
  for (const token of text.split(/[^\p{L}\p{N}.\u3002-]+/u)) {
    if (!token.includes('\u3002')) continue;
    for (const segment of token.split(/[.\u3002]{2,}/)) {
      const trimmed = trimEdgeSeparators(segment);
      if (!trimmed.includes('\u3002')) continue;
      if (hasEmbeddedIdeographicDotDomain(trimmed)) return true;
      const labels = trimmed.split(/[.\u3002]/);
      let runLength = 0;
      let runHasAscii = false;
      let prevWasTld = false;
      for (const label of labels) {
        const labelIsAscii = isAsciiLabel(label);
        if (runLength >= 1 && (runHasAscii || labelIsAscii) && hasHyphenTldPrefix(label)) {
          return true;
        }
        if (runLength >= 2 && runHasAscii && prevWasTld && label.startsWith('-')) {
          return true;
        }
        if (!isDomainLabel(label)) {
          runLength = 0;
          runHasAscii = false;
          prevWasTld = false;
          continue;
        }
        runLength += 1;
        if (labelIsAscii) runHasAscii = true;
        prevWasTld = TLD_RE.test(label);
        if (runLength >= 2 && runHasAscii && prevWasTld) {
          return true;
        }
      }
    }
  }
  return false;
}

function hasBareDomain(normalizedText) {
  return hasStrictDotDomain(normalizedText) || hasIdeographicDotDomain(normalizedText);
}

function containsUrlLike(text) {
  // Strip Other (\p{C}: control, format, lone surrogate, private-use,
  // unassigned), default-ignorable (variation selectors, CGJ, invisible Khmer
  // vowel marks U+17B4/U+17B5, Hangul fillers), and combining mark (\p{M}:
  // Mn/Mc/Me) code points before and after NFKC normalization. Stripping
  // before NFKC prevents marks from splitting tokens or composing ASCII bases
  // into non-ASCII letters around ideographic dots; stripping again after NFKC
  // removes marks produced by NFKC decompositions (such as composition-
  // exclusion letters and halfwidth kana sound marks). NFKC folds fullwidth
  // ASCII, mathematical alphanumerics, and compatibility punctuation while
  // keeping U+3002 distinct from '.' (mapping U+FF61 and U+FE12 to U+3002)
  // so multi-sentence CJK prose without spaces is not treated as a bare domain.
  const normalized = text
    .replace(URL_CHECK_STRIP_RE, '')
    .normalize('NFKC')
    .replace(URL_CHECK_STRIP_RE, '');
  // Authority/protocol-relative separators and UNC prefixes (e.g. ftp://, //host, \\host).
  if (/\/\/|\\\\/.test(normalized)) return true;
  // URI schemes without // (e.g. mailto:help, tel:help, javascript:..., data:..., file:/path).
  if (/[a-z0-9+.-]:\S/i.test(normalized)) return true;
  // Explicit www. host prefix (including ideographic dot lookalikes and
  // unspaced CJK prefixes) even with a single-character trailing label.
  if (/(?:^|[^a-z0-9_-])www[.\u3002]/iu.test(normalized)) return true;
  return hasBareDomain(normalized);
}

// The administrator owns the wording. This only refuses text that is not a
// single short line, or that carries a link, a mention, or a digit.
function normalizeNeutralInstruction(raw) {
  if (typeof raw !== 'string') return DEFAULT_NEUTRAL_INSTRUCTION;
  const text = raw.trim();
  if (text.length < 1 || text.length > NEUTRAL_INSTRUCTION_MAX_LENGTH) {
    return DEFAULT_NEUTRAL_INSTRUCTION;
  }
  // Line breaks, including the Unicode separators, and other control characters.
  if (/[\p{Cc}\u2028\u2029]/u.test(text)) return DEFAULT_NEUTRAL_INSTRUCTION;
  if (containsUrlLike(text)) return DEFAULT_NEUTRAL_INSTRUCTION;
  if (/[@\uFF20\uFE6B]/.test(text)) return DEFAULT_NEUTRAL_INSTRUCTION;
  if (/\p{N}/u.test(text)) return DEFAULT_NEUTRAL_INSTRUCTION;
  return text;
}

function normalizeRequiredSaveFields(raw) {
  if (raw === undefined || raw === null) return { required: [], invalid: [] };
  if (!Array.isArray(raw)) return { required: [], invalid: [INVALID_NOT_A_LIST] };
  const seen = new Set();
  let hasUnknownField = false;
  let hasNonString = false;
  for (const entry of raw) {
    if (typeof entry === 'string' && SAVE_FIELDS.includes(entry)) {
      seen.add(entry);
      continue;
    }
    if (typeof entry === 'string') hasUnknownField = true;
    else hasNonString = true;
  }
  const invalid = [];
  if (hasUnknownField) invalid.push(INVALID_UNKNOWN_FIELD);
  if (hasNonString) invalid.push(INVALID_NON_STRING);
  return { required: SAVE_FIELDS.filter((name) => seen.has(name)), invalid };
}

function offPolicy() {
  return {
    enabled: false,
    channelAudienceGuard: false,
    requiredSaveFields: [],
    neutralInstruction: DEFAULT_NEUTRAL_INSTRUCTION,
    invalid: [],
  };
}

// Accepts a raw policy or an already-normalized one; normalizing twice gives
// the same enabled, channelAudienceGuard, requiredSaveFields and
// neutralInstruction. `invalid` is reported only for an enabled policy.
function normalizeWordPreflightPolicy(raw) {
  if (!isPlainObject(raw) || own(raw, 'enabled') !== true) return offPolicy();
  const { required, invalid } = normalizeRequiredSaveFields(own(raw, 'requiredSaveFields'));
  return {
    enabled: true,
    channelAudienceGuard: own(raw, 'channelAudienceGuard') === true,
    requiredSaveFields: required,
    neutralInstruction: normalizeNeutralInstruction(own(raw, 'neutralInstruction')),
    invalid,
  };
}

function replyDecision(action, text, reason) {
  return { action, text, reason };
}

// Decides what a reply may be. A neutral instruction is exactly the policy's
// neutralInstruction and never contains any part of the candidate reply.
function decideChannelReply(input) {
  const args = isPlainObject(input) ? input : {};
  const policy = normalizeWordPreflightPolicy(own(args, 'policy'));
  const candidateReply = own(args, 'candidateReply');

  if (!policy.enabled) return replyDecision('deliver', candidateReply, 'policy-off');
  if (!policy.channelAudienceGuard) return replyDecision('deliver', candidateReply, 'guard-off');

  const surface = own(args, 'surface');
  if (typeof surface !== 'string' || !SURFACES.includes(surface)) {
    return replyDecision('hold', null, 'surface-unknown');
  }

  let reason;
  if (surface === 'direct') {
    if (own(args, 'confirmedPrivate') !== true) {
      return replyDecision(
        'neutral-instruction',
        policy.neutralInstruction,
        'direct-not-confirmed-private',
      );
    }
    reason = 'direct-confirmed-private';
  } else {
    // A directed mention does not by itself verify the audience.
    if (own(args, 'audienceVerified') !== true) {
      return replyDecision('neutral-instruction', policy.neutralInstruction, 'audience-unverified');
    }
    reason = 'audience-verified';
  }

  // With the guard on, only a string is delivered.
  if (typeof candidateReply !== 'string') {
    return replyDecision('hold', null, 'candidate-reply-invalid');
  }
  return replyDecision('deliver', candidateReply, reason);
}

function contextMatches(fieldContextId, currentContextId) {
  const a = fieldContextId === undefined ? null : fieldContextId;
  const b = currentContextId === undefined ? null : currentContextId;
  if (a === null && b === null) return true;
  return typeof a === 'string' && typeof b === 'string' && a === b;
}

function fieldIsMissing(name, fields, currentContextId, personVerified) {
  const field = isPlainObject(fields) ? own(fields, name) : undefined;
  if (!isPlainObject(field)) return true;
  const value = own(field, 'value');
  if (typeof value !== 'string' || value.trim() === '') return true;
  if (own(field, 'checked') !== true) return true;
  // Only an explicit `false` or an absent flag counts as fresh.
  const stale = own(field, 'stale');
  if (stale !== false && stale !== undefined) return true;
  if (!contextMatches(own(field, 'contextId'), currentContextId)) return true;
  if (name === 'requester' && personVerified !== true) return true;
  return false;
}

function saveDecision(decision, missingFields, uploadAllowed, reason) {
  return { decision, missingFields, chatDraftAllowed: true, uploadAllowed, reason };
}

// Decides whether a new DOCX save may proceed. On refusal the upload is not
// allowed, while chat-only drafting from the supplied brief continues.
function checkDocxSavePreflight(input) {
  const args = isPlainObject(input) ? input : {};
  const policy = normalizeWordPreflightPolicy(own(args, 'policy'));

  if (!policy.enabled) return saveDecision('allow', [], true, 'policy-off');

  const format = own(args, 'format');
  if (format === 'pptx') return saveDecision('not-applicable', [], true, 'format-not-covered');
  if (format !== 'docx') return saveDecision('refuse', [], false, 'format-unknown');

  if (policy.requiredSaveFields.length === 0) {
    return saveDecision('allow', [], true, 'no-required-fields');
  }

  const fields = own(args, 'fields');
  const currentContextId = own(args, 'currentContextId');
  const personVerified = own(args, 'personVerified');
  const missingFields = policy.requiredSaveFields.filter((name) =>
    fieldIsMissing(name, fields, currentContextId, personVerified),
  );

  if (missingFields.length > 0) {
    return saveDecision('refuse', missingFields, false, 'missing-required-fields');
  }
  return saveDecision('allow', [], true, 'required-fields-present');
}

module.exports = {
  SAVE_FIELDS,
  DEFAULT_NEUTRAL_INSTRUCTION,
  normalizeWordPreflightPolicy,
  decideChannelReply,
  checkDocxSavePreflight,
};
