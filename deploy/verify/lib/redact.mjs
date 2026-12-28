// Evidence and reasons pass through here before they are written or printed.
// Secret-shaped env values are removed by name. The values themselves are never logged.

const SECRET_NAME = /(?:^|_)(TOKEN|SECRET|PASSWORD|CREDENTIAL|KEY|BEARER)(?:_|$)|API_KEY|PRIVATE/;

const QUERY_SECRET =
  /([?&](?:code|access_token|id_token|refresh_token|client_secret|token|password|secret|sig|api_key|key)=)[^&\s#]+/gi;

export function secretValues(env) {
  const values = [];
  for (const [name, value] of Object.entries(env || {})) {
    if (typeof value !== 'string' || value.length < 12) continue;
    if (!SECRET_NAME.test(name)) continue;
    values.push(value);
  }
  values.sort((a, b) => b.length - a.length);
  return values;
}

export function redact(text, env) {
  let out = String(text ?? '');
  for (const value of secretValues(env)) {
    if (!value) continue;
    out = out.split(value).join('[redacted]');
  }
  out = out
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[redacted-jwt]')
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
      '[redacted-key]',
    )
    .replace(QUERY_SECRET, '$1[redacted]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[redacted-email]');
  return out;
}

export function clip(text, max) {
  const clean = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}…`;
}

export function excerpt(text, env, max = 500) {
  return clip(redact(text, env), max);
}

// Origin and path only. Query strings can carry codes and tokens.
export function safeUrl(value) {
  try {
    const url = new URL(value);
    if (url.username || url.password) return '';
    return `${url.origin}${url.pathname}`;
  } catch {
    return '';
  }
}
