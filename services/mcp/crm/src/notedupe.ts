/**
 * Per-thread note dedupe for crm_create_note (support 09180b97, Tenant D 2026-10-08/20).
 *
 * The mail-crm-ingest skill titles notes `<YYYY-MM-DD> <topic> [<thread key>]` and allows one note per
 * thread per day. It asks the agent to query before writing, but an agent that skips the check (or loses
 * its state file) wrote duplicates on a re-run. The tool now enforces it: a title ending in a bracketed
 * key is not created again while a note with the same key exists from the last 24 hours.
 */
export const DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;

const KEY_AT_END = /\[([A-Za-z0-9_-]{6,40})\]\s*$/;

/** The bracketed thread key at the end of a note title, or null. Only safe characters are accepted. */
export function threadKeyFromTitle(title: string | undefined | null): string | null {
  const m = KEY_AT_END.exec(String(title ?? ''));
  return m?.[1] ?? null;
}

/** The Twenty REST filter that lists notes carrying this key in their title. */
export function noteKeyFilter(key: string): string {
  return `title[like]:"%[${key}]%"`;
}

/** The most recent note (from a list) with this key in its title, created within the window before now. */
export function findRecentDuplicate(
  notes: Array<{ id?: string; title?: string; createdAt?: string }>,
  key: string,
  now: number,
  windowMs: number = DEDUPE_WINDOW_MS,
): { id?: string; title?: string; createdAt?: string } | null {
  const tag = `[${key}]`;
  let best: { id?: string; title?: string; createdAt?: string } | null = null;
  let bestTs = -Infinity;
  for (const n of notes ?? []) {
    if (!n || !String(n.title ?? '').includes(tag)) continue;
    const ts = Date.parse(String(n.createdAt ?? ''));
    if (!Number.isFinite(ts) || ts > now + 60_000 || now - ts > windowMs) continue;
    if (ts > bestTs) {
      best = n;
      bestTs = ts;
    }
  }
  return best;
}
