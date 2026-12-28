// Structured JSON logs with secret-shaped redaction (carried over from the
// legacy Fleet API's FLL_SECRET_RE, widened). Nothing else writes to stdout.

const SECRET_RE = new RegExp(
  [
    '-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----',
    String.raw`\b(?:api[_-]?key|secret|password|passwd|token|bearer|authorization)\b\s*[:=]\s*(?:Bearer\s+)?\S+`,
    String.raw`\bBearer\s+[A-Za-z0-9\-._~+/]+=*`,
    String.raw`\bAIza[0-9A-Za-z\-_]{20,}`,
    String.raw`\bxox[baprs]-[0-9A-Za-z-]{10,}`,
    String.raw`\bgh[pousr]_[A-Za-z0-9]{20,}`,
    String.raw`\bsk-[A-Za-z0-9]{20,}`,
    // axt_ tenant, axh_ hub-agent, axr_ runner bootstrap tokens
    String.raw`\bax[thrm]_[a-z0-9-]+_[A-Za-z0-9_-]{20,}`,
    String.raw`\bghs_[A-Za-z0-9]{20,}`,
    String.raw`\bya29\.[A-Za-z0-9\-_.]{20,}`,
    // Power-runner callback URLs are credentials. Never leave one in a log line.
    String.raw`https://\S*logic\.azure\.com\S*`,
    String.raw`[?&]sig=[^\s&]+`,
  ].join('|'),
  'gi',
);

export function redact(value) {
  if (value == null) return value;
  if (typeof value === 'string') return value.replace(SECRET_RE, '[REDACTED]');
  if (Array.isArray(value)) return value.map(redact);
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = /token|secret|password|authorization|credential/i.test(k) ? '[REDACTED]' : redact(v);
    }
    return out;
  }
  return value;
}

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
let threshold = LEVELS.info;

export function setLogLevel(level) {
  threshold = LEVELS[level] ?? LEVELS.info;
}

function emit(level, msg, fields) {
  if (LEVELS[level] < threshold) return;
  const line = {
    ts: new Date().toISOString(),
    level,
    msg: redact(String(msg)),
    ...(fields ? redact(fields) : {}),
  };
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  process.stdout.write(JSON.stringify(line) + '\n');
}

export const log = {
  debug: (m, f) => emit('debug', m, f),
  info: (m, f) => emit('info', m, f),
  warn: (m, f) => emit('warn', m, f),
  error: (m, f) => emit('error', m, f),
};
