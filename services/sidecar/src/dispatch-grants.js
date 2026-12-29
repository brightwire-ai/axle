// Card id parsing for the spoke proxy. The grant itself lives in the Control API
// `dispatch_grants` table. This process does not keep a second copy: on a card
// dispatch it asks the Control API to insert the row, then forwards the post.
const CARD_ID_RE = /^\d{1,32}$/;
const CARD_URL_RE =
  /^https:\/\/[a-z0-9][a-z0-9.-]{0,120}(?::\d{2,5})?\/(?:[A-Za-z0-9._~-]+\/)*cards\/(\d{1,32})\/?(?:\?[A-Za-z0-9._~%=&:+-]*)?$/;

/**
 * Card id from a card-only runner body, or null when the body is not that shape.
 * A wiki brief, a preview push, and any other body are null so they are not admitted here.
 */
export function cardDispatchId(bodyText) {
  let parsed;
  try {
    parsed = JSON.parse(String(bodyText ?? ''));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const keys = Object.keys(parsed);
  if (
    keys.length === 0 ||
    keys.some((key) => key !== 'card' && key !== 'cardId' && key !== 'submission')
  )
    return null;
  if (
    Object.hasOwn(parsed, 'submission') &&
    (parsed.submission === null ||
      typeof parsed.submission !== 'object' ||
      Array.isArray(parsed.submission))
  ) {
    return null;
  }
  let fromCard = '';
  if (typeof parsed.card === 'string' && parsed.card.trim()) {
    const text = parsed.card.trim();
    const url = CARD_URL_RE.exec(text);
    if (url) fromCard = url[1];
    else if (CARD_ID_RE.test(text)) fromCard = text;
    else return null;
  }
  let fromId = '';
  if (typeof parsed.cardId === 'string' && parsed.cardId.trim()) {
    const id = parsed.cardId.trim();
    if (!CARD_ID_RE.test(id)) return null;
    fromId = id;
  }
  if (!fromCard && !fromId) return null;
  if (fromCard && fromId && fromCard !== fromId) return null;
  return fromCard || fromId;
}
