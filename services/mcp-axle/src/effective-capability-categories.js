// Reconciles the category lists of a capabilities response with the tools the
// caller may actually use on this connection.
// The allow list is already gated by principal (a read-only observer loses the
// repository writes). The category lists come from wider sources: the reads are
// filtered by deployment only, and the repository writes come from the full
// repository tool set. Reported side by side, the categories can name a tool
// that is neither listed nor allowed for the caller.
// This file is pure: it reads no environment, performs no I/O, and never adds a
// name. It only removes category names that are not in the allow list. Every
// malformed input fails closed, to an empty list.

export const EFFECTIVE_CAPABILITY_NOTE =
  'Tool presence on this connection does not grant per-repository authorization; each repository call is still authorized separately.';

// Strings only, no empty names, first occurrence wins, original order kept.
// Anything that is not an array is an empty list.
function normalizeNames(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const names = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry === '' || seen.has(entry)) continue;
    seen.add(entry);
    names.push(entry);
  }
  return names;
}

// input: { allowedTools, reads, repoWrites }, each an array of tool names.
// Returns the normalized allow list, each category cut down to the names in
// that allow list, and the normalized original categories under `catalog`,
// which is marked non-authoritative so that a global catalog is not read as the
// caller's own permissions. Names are compared exactly.
export function reconcileEffectiveCapabilityCategories(input) {
  const source = input !== null && typeof input === 'object' ? input : {};
  const allowedTools = normalizeNames(source.allowedTools);
  const allowed = new Set(allowedTools);
  const catalogReads = normalizeNames(source.reads);
  const catalogRepoWrites = normalizeNames(source.repoWrites);
  return {
    allowedTools,
    reads: catalogReads.filter((name) => allowed.has(name)),
    repoWrites: catalogRepoWrites.filter((name) => allowed.has(name)),
    catalog: {
      reads: catalogReads,
      repoWrites: catalogRepoWrites,
      authoritative: false,
    },
    note: EFFECTIVE_CAPABILITY_NOTE,
  };
}
