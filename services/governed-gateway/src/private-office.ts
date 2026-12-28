/** Private hub run-turn capability. No caller arguments can mint it. */
export type PrivateOffice = { tenant: string; turn: string; expires: number };
export function parsePrivateOffice(
  raw: unknown,
  tenant?: string,
  now = Date.now(),
): PrivateOffice | null {
  if (typeof raw !== 'string' || raw.length > 400) return null;
  try {
    const v = JSON.parse(raw);
    if (!v || Array.isArray(v) || Object.keys(v).sort().join(',') !== 'expires,tenant,turn')
      return null;
    if (
      typeof v.tenant !== 'string' ||
      !/^[a-z][a-z0-9-]{0,62}$/.test(v.tenant) ||
      (tenant && v.tenant !== tenant)
    )
      return null;
    if (
      typeof v.turn !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v.turn)
    )
      return null;
    if (
      !Number.isSafeInteger(v.expires) ||
      v.expires <= now ||
      v.expires > now + 2 * 60 * 60 * 1000
    )
      return null;
    return v;
  } catch {
    return null;
  }
}
