// Refusal fields on 401/403 access-log lines. `reason` is a short code, the same
// value the JSON body returns as `code`. `principal` is only human, agent,
// service, or anonymous. Neither field carries a token, an email, or any other
// personal identifier.

const REASON_RE = /^[a-z][a-z0-9_]{0,48}$/;

const EXACT = Object.freeze({
  'authentication required': 'missing_token',
  'invalid token': 'invalid_token',
  'invalid token: malformed': 'malformed_token',
  'invalid token: algorithm not accepted': 'bad_algorithm',
  'invalid token: critical header not supported': 'unsupported_header',
  'invalid token: issuer not accepted': 'wrong_issuer',
  'invalid token: kid missing': 'missing_kid',
  'invalid token: unknown signing key': 'unknown_key',
  'invalid token: bad signature': 'bad_signature',
  'invalid token: exp missing': 'missing_expiry',
  'invalid token: expired': 'expired',
  'invalid token: not yet valid': 'not_yet_valid',
  'invalid token: issued in the future': 'issued_in_future',
  'invalid token: audience not accepted': 'wrong_audience',
  'invalid token: not an access token': 'wrong_token_type',
  'invalid token: sub missing': 'missing_subject',
  'service account is in no hub-admin group': 'not_hub_admin',
  'service account is not a hub principal': 'not_hub_principal',
  'service account token has no client': 'missing_client',
  'human principal needs an email claim': 'missing_email',
  'human principal needs a verified email': 'unverified_email',
  'human token has group overage; unresolved groups are refused': 'group_overage',
  'human principal is in no hub-admin group': 'not_hub_admin',
  'human principal needs multi-factor authentication': 'mfa_required',
  'human principal not accepted on this route': 'route_not_allowed',
  'tenant-bound operator token on a hub route': 'tenant_bound',
  'operator token is not bound to this tenant': 'wrong_tenant',
  'hub token required': 'hub_token_required',
  'token is not scoped to this tenant': 'wrong_tenant',
  'token is not scoped to tenants': 'wrong_tenant',
  'assistant turn identity refused': 'assistant_identity',
  'gateway audit credential is ingest-only': 'ingest_only',
  'platform edge credential is platform-repo only': 'platform_edge_only',
  'module credential permits own-tenant HTML only': 'module_scope',
  'invalid webhook secret': 'invalid_webhook',
  'invalid webhook token': 'invalid_webhook',
  'platform credential was refused': 'platform_refused',
  'platform credential refused': 'platform_refused',
});

const TOKEN_TAIL = Object.freeze({
  malformed: 'malformed_token',
  expired: 'expired',
  'audience not accepted': 'wrong_audience',
  'issuer not accepted': 'wrong_issuer',
  'bad signature': 'bad_signature',
  'exp missing': 'missing_expiry',
  'not an access token': 'wrong_token_type',
  'sub missing': 'missing_subject',
});

const PATTERNS = Object.freeze([
  [/^scope [\w:.-]+(?: or [\w:.-]+)+ required$/, 'scope_required'],
  [/^scope [\w:.-]+ required$/, 'scope_required'],
  [/^hub token or scope [\w:.-]+ required$/, 'scope_required'],
  [/^cannot delegate scopes you do not hold: /, 'scopes_not_held'],
  [/^Self-review refused for /, 'self_review'],
  [/^workflow token refused: /, 'workflow_token'],
]);

// A value that would copy a token, an email, or a long opaque string into the log.
const IDENTIFIER = /@|bearer|\beyJ|\b(?:axt|axh|axr|axm|gh[pousr])_|[A-Za-z0-9_-]{24,}/i;

const COARSE = Object.freeze({
  human: 'human',
  agent: 'agent',
  service: 'service',
  anonymous: 'anonymous',
  'hub-agent': 'agent',
  assistant: 'agent',
  runner: 'agent',
  hub: 'service',
  tenant: 'service',
  module: 'service',
  'service-account': 'service',
  'gateway-audit': 'service',
  'platform-edge': 'service',
});

export function isSafeReason(value) {
  return typeof value === 'string' && REASON_RE.test(value);
}

function messageOf(err) {
  return typeof err?.message === 'string' ? err.message : '';
}

function safeCode(value) {
  return isSafeReason(value) ? value : '';
}

/** Short refusal code for a 401 or 403. Matches `code` on the JSON body. */
export function refusalCode(err, status) {
  const fromDetails = safeCode(err?.details?.code);
  if (fromDetails) return fromDetails;
  const fromErr = safeCode(err?.code);
  if (fromErr) return fromErr;
  const message = messageOf(err);
  if (Object.hasOwn(EXACT, message)) return EXACT[message];
  const tail = /^invalid (?:ID |workflow )?token: (.+)$/.exec(message);
  if (tail) return TOKEN_TAIL[tail[1]] || 'invalid_token';
  for (const [re, code] of PATTERNS) if (re.test(message)) return code;
  if (
    message &&
    message.length <= 80 &&
    !IDENTIFIER.test(message) &&
    /^[A-Za-z][A-Za-z0-9 .,:'()-]*$/.test(message)
  ) {
    const slug = message
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, 48)
      .replace(/_$/, '');
    if (isSafeReason(slug)) return slug;
  }
  return status === 401 ? 'unauthorized' : 'forbidden';
}

export function coarsePrincipalKind(kind) {
  return COARSE[kind] || 'anonymous';
}

/** Principal kind for a refusal line. Uses the authenticated principal when the request got that far. */
export function refusalPrincipalKind(principal, err) {
  if (principal?.kind && Object.hasOwn(COARSE, principal.kind))
    return coarsePrincipalKind(principal.kind);
  if (err && Object.hasOwn(COARSE, err.accessKind)) return coarsePrincipalKind(err.accessKind);
  const message = messageOf(err);
  if (
    message.startsWith('human ') ||
    message.startsWith('tenant-bound operator') ||
    message.startsWith('operator token is not bound')
  )
    return 'human';
  if (message.startsWith('service account')) return 'service';
  if (
    message.startsWith('assistant ') ||
    message.startsWith('hub-agent') ||
    message === 'hub agent required'
  )
    return 'agent';
  return 'anonymous';
}

/**
 * Copy of a 401/403 body with a safe `code`. An existing safe `code` is kept so the
 * access log and the caller see the same value. Anything else is replaced.
 */
export function stampRefusalBody(status, body, err) {
  if (status !== 401 && status !== 403) return body;
  const payload = body && typeof body === 'object' && !Array.isArray(body) ? { ...body } : {};
  if (!isSafeReason(payload.code)) payload.code = refusalCode(err, status);
  return payload;
}
