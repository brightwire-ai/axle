import { loadProfile } from './manifest.mjs';
import { expandVerify } from './registry.mjs';
import { readResults } from './result.mjs';

export const CLOSE_RULE =
  'A card closes only when every check its verify id expands to has a RESULT status of pass. skip, fail, and a missing result leave the card open. Cards with no verify id are manual and are not closed by this helper.';

function latestByCheck(results) {
  const ordered = results.map((result, index) => ({ result, index }));
  ordered.sort((a, b) => {
    if (a.result.timestamp === b.result.timestamp) return a.index - b.index;
    return a.result.timestamp < b.result.timestamp ? -1 : 1;
  });
  const latest = new Map();
  for (const item of ordered) {
    if (item.result.checkId === 'e2e-standard') continue;
    latest.set(item.result.checkId, item.result);
  }
  return latest;
}

// results is an array of RESULT objects, or a directory of *.RESULT.json files.
// A rollup file whose checkId is e2e-standard does not by itself satisfy p4-e2e.
export function cardsSatisfied(resultsOrDir, { profile, root } = {}) {
  if (!profile) throw new Error('profile is required');
  const manifest = loadProfile(profile, root);
  const read =
    typeof resultsOrDir === 'string'
      ? readResults(resultsOrDir)
      : { valid: resultsOrDir || [], invalid: [] };
  const latest = latestByCheck(read.valid);
  const satisfied = [];
  const open = [];
  const manual = [];
  for (const card of manifest.cards) {
    if (!card.verify) {
      manual.push(card.key);
      continue;
    }
    const ids = expandVerify(card.verify, manifest.name);
    const checks = ids.map((id) => {
      const result = latest.get(id);
      if (!result) return { id, status: 'missing', reason: 'no RESULT.json' };
      return { id, status: result.status, reason: result.reason || '', cardKey: result.cardKey };
    });
    if (checks.every((item) => item.status === 'pass'))
      satisfied.push({ key: card.key, verify: card.verify, checks });
    else open.push({ key: card.key, verify: card.verify, checks });
  }
  return {
    profile: manifest.name,
    satisfied,
    open,
    manual,
    invalid: read.invalid,
    rule: CLOSE_RULE,
  };
}
