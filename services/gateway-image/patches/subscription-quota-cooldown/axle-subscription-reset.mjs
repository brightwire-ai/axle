/**
 * Subscription cooldown follows the profile's reported reset.
 *
 * A billing disable used to run until the next weekly clock (Monday 00:00 UTC
 * by default) even when xAI or OpenAI had already named an earlier reset.
 * That clock is gone. When a usage or status snapshot has an exhausted
 * window with a reset timestamp, that timestamp is the cooldown for the one
 * profile whose credential was queried (profile id, else account email, else
 * the only oauth/token profile of that provider). Another account on the same
 * provider keeps its own window. A reset that has already passed means
 * re-check on the short upstream backoff. A snapshot with no exhausted
 * window releases that one profile's stored billing disable to `now` so the
 * next turn re-checks — that is how a leftover Monday pin lifts — and leaves
 * blockedUntil, auth_permanent and token-per-minute cooldowns untouched.
 *
 * This module never reads credentials and does not log.
 */

const noted = new Map();

const CLEARED_FAILURE_KEYS = Object.freeze([
  'blockedUntil',
  'blockedReason',
  'blockedSource',
  'blockedModel',
  'blockedScope',
  'cooldownUntil',
  'cooldownReason',
  'cooldownClassification',
  'cooldownModel',
  'disabledUntil',
  'disabledReason',
  'failureCounts',
]);

export function resetNotedResetsForTest() {
  noted.clear();
}

export function providerKey(provider) {
  return String(provider ?? '')
    .trim()
    .toLowerCase();
}

/** Unix seconds and epoch milliseconds both arrive as numbers. ISO strings too. */
export function normalizeResetMs(value) {
  if (typeof value === 'string' && value.trim()) {
    const asNum = Number(value.trim());
    if (Number.isFinite(asNum) && asNum > 0) return normalizeResetMs(asNum);
    const parsed = Date.parse(value.trim());
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  const n = typeof value === 'number' ? value : NaN;
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
}

function usedPercentOf(window) {
  const raw = window?.usedPercent ?? window?.used_percent;
  const n =
    typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) ? n : null;
}

function resetOf(window) {
  return normalizeResetMs(window?.resetAt ?? window?.reset_at);
}

/**
 * Latest future reset among windows at or over 100%.
 * 0 when an exhausted window's reset is already past and none are still ahead.
 * null when no exhausted window carries a reset (do not move a disable).
 */
export function reportedResetMs(windows, now) {
  const list = Array.isArray(windows) ? windows : [];
  const t = Number.isFinite(now) ? now : Date.now();
  let future = null;
  let sawPast = false;
  for (const window of list) {
    const pct = usedPercentOf(window);
    if (pct === null || pct < 100) continue;
    const reset = resetOf(window);
    if (reset === null) continue;
    if (reset > t) future = future === null ? reset : Math.max(future, reset);
    else sawPast = true;
  }
  if (future !== null) return future;
  if (sawPast) return 0;
  return null;
}

export function noteProfileUsage(profileId, windows, now = Date.now()) {
  const id = String(profileId ?? '').trim();
  if (!id || !Array.isArray(windows) || windows.length === 0) return false;
  noted.set(id, { windows, at: now });
  return true;
}

export function forgetProfileReset(profileId) {
  noted.delete(String(profileId ?? '').trim());
}

/** null when this process has not seen an exhausted window with a reset for this profile. */
export function peekProfileReset(profileId, now = Date.now()) {
  const row = noted.get(String(profileId ?? '').trim());
  if (!row) return null;
  return reportedResetMs(row.windows, now);
}

function withIdentity(row) {
  const out = { provider: row.provider, windows: row.windows };
  if (typeof row.profileId === 'string' && row.profileId.trim())
    out.profileId = row.profileId.trim();
  if (typeof row.accountEmail === 'string' && row.accountEmail.trim())
    out.accountEmail = row.accountEmail.trim();
  return out;
}

/** A row that names the one profile it belongs to, by id or by account email. */
function hasIdentity(row) {
  if (typeof row?.profileId === 'string' && row.profileId.trim()) return true;
  return typeof row?.accountEmail === 'string' && row.accountEmail.trim() !== '';
}

/**
 * A successful read with no windows is still news: it says that profile is not
 * exhausted, which is what releases a leftover weekly pin. Keep it when the row
 * names its profile. An error row (timeout, failed poll) says nothing and is
 * dropped, as is a successful empty row nobody can be scoped to.
 */
export function entriesFromSummary(summary) {
  const providers = Array.isArray(summary?.providers) ? summary.providers : [];
  return providers
    .filter(
      (row) =>
        row &&
        row.error == null &&
        Array.isArray(row.windows) &&
        (row.windows.length > 0 || hasIdentity(row)),
    )
    .map((row) => withIdentity(row));
}

export function entriesFromUsageMap(usageByProvider) {
  const out = [];
  if (!usageByProvider || typeof usageByProvider.entries !== 'function') return out;
  for (const [provider, usage] of usageByProvider) {
    if (!usage || !Array.isArray(usage.windows)) continue;
    if (usage.windows.length === 0 && (usage.error != null || !hasIdentity(usage))) continue;
    out.push(withIdentity({ provider, ...usage }));
  }
  return out;
}

function profileEmail(profileId, profile) {
  const explicit = typeof profile?.email === 'string' ? profile.email.trim().toLowerCase() : '';
  if (explicit) return explicit;
  const id = String(profileId ?? '');
  const colon = id.indexOf(':');
  const rest =
    colon >= 0
      ? id
          .slice(colon + 1)
          .trim()
          .toLowerCase()
      : '';
  return rest.includes('@') ? rest : '';
}

/**
 * The one oauth/token profile a usage snapshot belongs to.
 * An explicit profile id wins. Otherwise the account email, including the
 * email embedded in ids such as xai:admin@example.com. With neither, and
 * more than one profile for the provider, nobody is updated.
 */
export function resolveUsageProfileId(store, entry) {
  const profiles = store?.profiles && typeof store.profiles === 'object' ? store.profiles : {};
  const key = providerKey(entry?.provider);
  if (!key) return null;
  const oauth = Object.entries(profiles).filter(
    ([, profile]) =>
      profile &&
      (profile.type === 'oauth' || profile.type === 'token') &&
      providerKey(profile.provider) === key,
  );
  const wantedId = typeof entry?.profileId === 'string' ? entry.profileId.trim() : '';
  if (wantedId) return oauth.some(([id]) => id === wantedId) ? wantedId : null;
  const email =
    typeof entry?.accountEmail === 'string' ? entry.accountEmail.trim().toLowerCase() : '';
  if (email) {
    const hits = oauth.filter(([id, profile]) => profileEmail(id, profile) === email);
    return hits.length === 1 ? hits[0][0] : null;
  }
  return oauth.length === 1 ? oauth[0][0] : null;
}

/** Same failure fields a new sign-in clears. `changed` is false when there was nothing to clear. */
export function clearProfileCooldown(stats) {
  if (!stats || typeof stats !== 'object') return { changed: false, stats };
  const next = { ...stats, errorCount: 0 };
  let changed = typeof stats.errorCount === 'number' && stats.errorCount !== 0;
  for (const key of CLEARED_FAILURE_KEYS) {
    if (next[key] !== undefined) changed = true;
    delete next[key];
  }
  return { changed, stats: next };
}

/**
 * Patch for one profile's usageStats row.
 * Future reset: hold a billing disable (and an existing subscription_limit
 * block) until that instant. Past reset: release those two fields so the
 * next turn re-checks. auth_permanent and rate_limit cooldowns stay put.
 */
export function alignmentPatch(stats, reported, now) {
  if (typeof reported !== 'number' || !Number.isFinite(reported)) return null;
  const t = Number.isFinite(now) ? now : Date.now();
  const next = {};
  let changed = false;
  if (reported <= t) {
    if (
      stats?.disabledReason === 'billing' &&
      typeof stats.disabledUntil === 'number' &&
      stats.disabledUntil > t
    ) {
      next.disabledUntil = t;
      changed = true;
    }
    if (
      stats?.blockedReason === 'subscription_limit' &&
      typeof stats.blockedUntil === 'number' &&
      stats.blockedUntil > t
    ) {
      next.blockedUntil = t;
      changed = true;
    }
    return changed ? next : null;
  }
  if (stats?.disabledReason !== 'auth_permanent') {
    if (stats?.disabledUntil !== reported || stats?.disabledReason !== 'billing') {
      next.disabledUntil = reported;
      next.disabledReason = 'billing';
      changed = true;
    }
  }
  if (stats?.blockedReason === 'subscription_limit' && stats.blockedUntil !== reported) {
    next.blockedUntil = reported;
    changed = true;
  }
  return changed ? next : null;
}

/**
 * A stored billing disable with no reported reset behind it anywhere — not
 * in this snapshot, not in anything this process noted for the profile — is
 * a leftover weekly pin from the old clock fallback. Release it to `now` so
 * the next turn re-checks the provider instead of sitting out the week. A
 * profile that really is still exhausted is disabled again on that turn, on
 * upstream's short backoff rather than for a week.
 * Only disabledUntil/disabledReason move: blockedUntil, auth_permanent,
 * rate_limit and cooldownUntil are left exactly as they are.
 */
function staleBillingPinPatch(stats, profileId, now) {
  if (stats?.disabledReason !== 'billing') return null;
  if (
    typeof stats.disabledUntil !== 'number' ||
    !Number.isFinite(stats.disabledUntil) ||
    stats.disabledUntil <= now
  )
    return null;
  if (peekProfileReset(profileId, now) !== null) return null;
  return { disabledUntil: now, disabledReason: 'billing' };
}

export function planResetUpdates(store, entries, now = Date.now()) {
  const plans = [];
  const profiles = store?.profiles && typeof store.profiles === 'object' ? store.profiles : {};
  for (const entry of Array.isArray(entries) ? entries : []) {
    const reported = reportedResetMs(entry?.windows, now);
    const profileId = resolveUsageProfileId({ profiles }, entry);
    if (!profileId) continue;
    noteProfileUsage(profileId, entry?.windows, now);
    if (reported == null) {
      const stale = staleBillingPinPatch(store?.usageStats?.[profileId], profileId, now);
      if (stale) plans.push({ profileId, patch: stale });
      continue;
    }
    const patch = alignmentPatch(store.usageStats?.[profileId], reported, now);
    if (patch) plans.push({ profileId, patch });
  }
  return plans;
}

export function applyResetPlans(store, plans) {
  if (!store || !Array.isArray(plans) || plans.length === 0) return false;
  store.usageStats = store.usageStats ?? {};
  let changed = false;
  for (const { profileId, patch } of plans) {
    if (!profileId || !patch) continue;
    const stats = store.usageStats[profileId] ?? {};
    let rowChanged = false;
    for (const [key, value] of Object.entries(patch)) {
      if (stats[key] !== value) rowChanged = true;
    }
    if (!rowChanged) continue;
    store.usageStats[profileId] = { ...stats, ...patch };
    changed = true;
  }
  return changed;
}

/** OpenAI wham's blockedUntil must not lose to a longer billing disable. */
export function clampBillingDisabledUntil(computed, blockedUntil) {
  const current = computed?.disabledUntil;
  if (computed?.disabledReason !== 'billing') return current;
  if (typeof blockedUntil !== 'number' || !Number.isFinite(blockedUntil) || blockedUntil <= 0)
    return current;
  if (typeof current === 'number' && Number.isFinite(current) && current > blockedUntil)
    return blockedUntil;
  return current;
}
