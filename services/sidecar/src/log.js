const SECRET_RE = new RegExp(
  [
    String.raw`\bBearer\s+[A-Za-z0-9\-._~+/]+=*`,
    String.raw`\b(?:api[_-]?key|secret|password|passwd|token|bearer|authorization)\b\s*[:=]\s*(?:Bearer\s+)?\S+`,
    String.raw`\baxt_[a-z0-9-]+_[A-Za-z0-9_-]{20,}`,
    String.raw`\bya29\.[A-Za-z0-9\-_.]{20,}`,
    String.raw`\bsk-[A-Za-z0-9]{20,}`,
    String.raw`\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}`,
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

function emit(level, msg, fields) {
  process.stdout.write(
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    JSON.stringify({
      ts: new Date().toISOString(),
      level,
      msg: redact(String(msg)),
      ...(fields ? redact(fields) : {}),
    }) + '\n',
  );
}

export const log = {
  debug: (m, f) => (process.env.AXLE_LOG_DEBUG ? emit('debug', m, f) : undefined),
  info: (m, f) => emit('info', m, f),
  warn: (m, f) => emit('warn', m, f),
  error: (m, f) => emit('error', m, f),
};
