// Hub seats the Control API addresses by role (#1194 follow-up). The Brightwire hub runs the
// seven-seat `hub` pack: ticket and blocker wakes go to sonya-support and seat-activation is
// handed to diego-deployment. A customer hub on the `hub-customer` pack runs main, engineering
// and reviewer only. The chart sets the seats (controlApi.hubSeats -> HUB_TRIAGE_PERSONA,
// HUB_DEPLOYMENT_PERSONA); the defaults keep the Brightwire hub unchanged.
//
// Fallback: when the hub's roster (its unrevoked hub-agent tokens) is known and does not
// list the configured seat, the role goes to `main`. An empty or unreadable roster keeps
// the configured seat, so a hub that has not minted its seat tokens yet behaves as before.

export const HUB_SEAT_DEFAULTS = Object.freeze({
  triage: 'sonya-support',
  deployment: 'diego-deployment',
});
export const HUB_SEAT_FALLBACK = 'main';
export const HUB_SEAT_ROLES = Object.freeze(Object.keys(HUB_SEAT_DEFAULTS));

const SEAT_RE = /^[a-z][a-z0-9-]{0,40}$/;

export function isHubSeat(value) {
  return SEAT_RE.test(String(value || ''));
}

/** The configured seat, or `main` when a non-empty roster does not list it. */
export function resolveHubSeat(configured, roster) {
  const seat = isHubSeat(configured) ? configured : HUB_SEAT_FALLBACK;
  const known = Array.isArray(roster) ? roster.filter(isHubSeat) : [];
  if (!known.length || known.includes(seat)) return seat;
  return HUB_SEAT_FALLBACK;
}

/** Defaults overlaid with the given seats; an invalid id keeps the default. */
export function hubSeatsWithDefaults(seats = {}) {
  const out = { ...HUB_SEAT_DEFAULTS };
  for (const role of HUB_SEAT_ROLES) {
    if (isHubSeat(seats?.[role])) out[role] = seats[role];
  }
  return out;
}
