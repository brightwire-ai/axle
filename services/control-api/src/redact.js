// Secret-pattern redaction for text the Control API hands to hub personas (GET /api/repos/*/file,
// code search snippets, PR bodies). The allowlisted repositories are meant to hold no secret values
// (gitleaks runs in their CI), but a persona's context window is not a place to find out: every
// match of a gitleaks-style pattern is replaced with `[redacted:<rule>]` on the way out and the count
// per rule is reported so the reader knows something was hidden. Patterns follow the gitleaks default
// config (provider prefixes, PEM blocks, generic `key = "<long random>"` assignments) plus the Axle
// token prefixes (`axh_`, `axt_`, `axr_`) the API mints itself. False positives (a sha256 digest in a
// values file, a long identifier) are acceptable: the reader sees where and can ask a human.

export const RULES = Object.freeze([
  {
    id: 'private-key',
    re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/g,
  },
  { id: 'axle-token', re: /\b(?:axh|axt|axr)_[A-Za-z0-9-]+_[A-Za-z0-9_-]{20,}/g },
  { id: 'github-token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g },
  { id: 'github-fine-grained', re: /\bgithub_pat_[A-Za-z0-9_]{60,}\b/g },
  { id: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'openai-key', re: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}\b/g },
  { id: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: 'gcp-service-account', re: /"private_key_id"\s*:\s*"[0-9a-f]{40}"/g },
  { id: 'aws-access-key', re: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g },
  { id: 'slack-token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { id: 'stripe-key', re: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{20,}\b/g },
  { id: 'sendgrid-key', re: /\bSG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/g },
  { id: 'twilio-key', re: /\bSK[0-9a-fA-F]{32}\b/g },
  { id: 'mailgun-key', re: /\bkey-[0-9a-zA-Z]{32}\b/g },
  {
    id: 'cloudflare-token',
    re: /\b(?:cloudflare|cf)[_-]?(?:api[_-]?)?token\b[^\n]{0,20}?[:=]\s*["']?[A-Za-z0-9_-]{40}\b/gi,
  },
  { id: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { id: 'basic-auth-url', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{4,}@[^\s/]+/gi },
  // Generic assignment: password/secret/token/api key = "<16+ chars with some entropy>". gitleaks
  // "generic-api-key" shape; quoted values only, so YAML keys that merely *name* a secret survive.
  {
    id: 'generic-secret',
    re: /\b[A-Za-z0-9_-]*(?:password|passwd|pwd|secret|token|key)\s*[:=]\s*["'`]([A-Za-z0-9+/=_.\-!@#$%^&*]{16,})["'`]/gi,
    group: 1,
  },
]);

const PLACEHOLDER_RE =
  /^(?:\$\{?[A-Z_][A-Z0-9_]*\}?|<[^>]+>|\{\{.*\}\}|(?:x|X|\*|\.){8,}|changeme.*|replace.*|example.*|placeholder.*|redacted.*|dummy.*|your[_-].*|todo.*)$/;

/**
 * Redact secret-shaped substrings. Returns { text, redactions: {rule: count}, total }.
 * `generic-secret` keeps the key and blanks only the quoted value; placeholder-looking values
 * (`${VAR}`, `<value>`, `xxxxxxxx`, `changeme`) are left alone.
 */
export function redactSecrets(input) {
  let text = String(input ?? '');
  const redactions = {};
  let total = 0;
  for (const rule of RULES) {
    text = text.replace(rule.re, (match, g1) => {
      if (rule.group) {
        if (PLACEHOLDER_RE.test(String(g1))) return match;
        redactions[rule.id] = (redactions[rule.id] || 0) + 1;
        total += 1;
        return match.replace(g1, `[redacted:${rule.id}]`);
      }
      redactions[rule.id] = (redactions[rule.id] || 0) + 1;
      total += 1;
      return `[redacted:${rule.id}]`;
    });
  }
  return { text, redactions, total };
}

/** True when the buffer looks like text: no NUL bytes and valid UTF-8 (few replacement characters). */
export function looksLikeText(buf) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!buf || !buf.length) return true;
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  if (sample.includes(0)) return false;
  const decoded = sample.toString('utf8');
  let bad = 0;
  for (const ch of decoded) if (ch === '�') bad += 1;
  return bad <= Math.max(2, decoded.length / 200);
}
