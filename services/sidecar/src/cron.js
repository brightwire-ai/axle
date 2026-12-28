// Five-field cron matcher (minute hour dom month dow) supporting *, */n, a-b,
// a-b/n and lists. Enough for sidecar.backupSchedule; no seconds, no names.

function parseField(field, min, max) {
  const set = new Set();
  for (const part of field.split(',')) {
    const m = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part.trim());
    if (!m) throw new Error(`invalid cron field: ${field}`);
    const lo = m[1] === '*' ? min : Number(m[1]);
    let hi = m[1] === '*' ? max : m[2] !== undefined ? Number(m[2]) : lo;
    const step = m[3] !== undefined ? Number(m[3]) : 1;
    if (m[1] !== '*' && m[2] === undefined && m[3] !== undefined) hi = max; // "5/10" -> from 5 by 10
    if (lo < min || hi > max || lo > hi || step < 1)
      throw new Error(`cron field out of range: ${field}`);
    for (let v = lo; v <= hi; v += step) set.add(v);
  }
  return set;
}

export function parseCron(expr) {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) throw new Error(`cron expression must have 5 fields: ${expr}`);
  return {
    minute: parseField(f[0], 0, 59),
    hour: parseField(f[1], 0, 23),
    dom: parseField(f[2], 1, 31),
    month: parseField(f[3], 1, 12),
    dow: parseField(f[4], 0, 7),
  };
}

/** True when the UTC minute of `date` matches the schedule. */
export function cronMatches(parsed, date) {
  const dow = date.getUTCDay();
  return (
    parsed.minute.has(date.getUTCMinutes()) &&
    parsed.hour.has(date.getUTCHours()) &&
    parsed.dom.has(date.getUTCDate()) &&
    parsed.month.has(date.getUTCMonth() + 1) &&
    (parsed.dow.has(dow) || (dow === 0 && parsed.dow.has(7)))
  );
}

/** Minute key (UTC) used to run a schedule at most once per matching minute. */
export function minuteKey(date) {
  return date.toISOString().slice(0, 16);
}
