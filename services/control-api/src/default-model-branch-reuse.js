// Pure planner for the default-model Save branch (model-auth/<slug>/<family>-model-save). Given the composed
// one-key change and any open pull request on that branch, it classifies: open a new branch from the current
// base, reuse the pull request, or surface it for recovery. No imports, no I/O, inputs are not mutated.
//
// It only classifies. It never relaxes the single-key merge guard (assertOneKeyDiff / assertDefaultModelDiff in
// modelauth.js), and it never proposes to close, force-push, merge, or rewrite the base.

export const DEFAULT_MODEL_BRANCH_RECOVERY =
  'The existing save pull request cannot be reused safely. Review it, then close it or bring its branch up to ' +
  'date from the current base, and Save again.';

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (obj, key) => (isRecord(obj) && Object.hasOwn(obj, key) ? obj[key] : undefined);
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sortedUnique = (list) => [...new Set(list)].sort(byName);

const SHA_RE = /^[0-9a-f]{40}$/;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;
const DIFF_PREAMBLE_RE =
  /^(?:diff --git .+|index [0-9a-f]+\.\.[0-9a-f]+(?: \d+)?|(?:new file|deleted file|old|new) mode \d+)$/;
const ALLOWED_FILE_STATUSES = new Set(['added', 'modified']);
const allowedStatus = (status) => status === undefined || ALLOWED_FILE_STATUSES.has(status);

/** A 40-hex commit sha as a lowercase string; null when missing or not a valid commit sha. */
function shaOf(value) {
  if (typeof value !== 'string') return null;
  const sha = value.trim().toLowerCase();
  return SHA_RE.test(sha) ? sha : null;
}

/** A patch is readable only when it is a valid unified diff with at least one added or removed line. */
function readablePatch(patch) {
  if (typeof patch !== 'string' || !patch) return false;
  const lines = patch.split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (!lines.length) return false;
  for (let k = 0; k < lines.length; k += 1) {
    if (lines[k].endsWith('\r')) lines[k] = lines[k].slice(0, -1);
  }

  let i = 0;
  while (i < lines.length && DIFF_PREAMBLE_RE.test(lines[i])) i += 1;
  if (i < lines.length && lines[i].startsWith('--- ')) {
    if (i + 1 >= lines.length || !lines[i + 1].startsWith('+++ ')) return false;
    i += 2;
  }

  let hunks = 0;
  let changed = 0;
  while (i < lines.length) {
    const header = HUNK_HEADER_RE.exec(lines[i]);
    if (!header) return false;
    const oldStart = Number(header[1]);
    const oldCount = header[2] === undefined ? 1 : Number(header[2]);
    const newStart = Number(header[3]);
    const newCount = header[4] === undefined ? 1 : Number(header[4]);
    if (
      !Number.isSafeInteger(oldStart) ||
      !Number.isSafeInteger(oldCount) ||
      !Number.isSafeInteger(newStart) ||
      !Number.isSafeInteger(newCount) ||
      (oldCount > 0 && oldStart === 0) ||
      (newCount > 0 && newStart === 0) ||
      (oldCount === 0 && newCount === 0)
    ) {
      return false;
    }

    hunks += 1;
    i += 1;
    let oldSeen = 0;
    let newSeen = 0;
    let prevOp = null;
    while (i < lines.length && !lines[i].startsWith('@@')) {
      const line = lines[i];
      if (line === '\\ No newline at end of file') {
        if (prevOp === null) return false;
        prevOp = null;
        i += 1;
        continue;
      }
      const op = line[0];
      if (op === ' ') {
        oldSeen += 1;
        newSeen += 1;
      } else if (op === '-') {
        oldSeen += 1;
        changed += 1;
      } else if (op === '+') {
        newSeen += 1;
        changed += 1;
      } else {
        return false;
      }
      prevOp = op;
      i += 1;
    }
    if (oldSeen !== oldCount || newSeen !== newCount) return false;
  }

  return hunks > 0 && changed > 0;
}

function prOf(existing) {
  const number = own(existing, 'number');
  const url = own(existing, 'url');
  return {
    number: Number.isSafeInteger(number) && number > 0 ? number : null,
    url: typeof url === 'string' && url ? url : null,
  };
}

const create = (reason) => ({ action: 'create', pr: null, extraFiles: [], reason, recovery: null });
const reuse = (existing, reason) => ({
  action: 'reuse',
  pr: prOf(existing),
  extraFiles: [],
  reason,
  recovery: null,
});
const recover = (existing, reason, extraFiles = []) => ({
  action: 'recover',
  pr: prOf(existing),
  extraFiles: sortedUnique(extraFiles),
  reason,
  recovery: DEFAULT_MODEL_BRANCH_RECOVERY,
});

/** The composed paths, or null when the composed change is not a usable { path: text } map holding `path`. */
function composedPathsOf(path, composedFiles) {
  if (typeof path !== 'string' || !path || !isRecord(composedFiles)) return null;
  const paths = Object.keys(composedFiles);
  if (!paths.includes(path)) return null;
  if (paths.some((p) => !p || typeof composedFiles[p] !== 'string')) return null;
  return paths;
}

/**
 * Decide what the default-model Save does with its fixed branch. Rules, first match wins:
 *   1. no existing pull request: create (a new branch from the current base);
 *   2. the existing pull request is a draft: recover;
 *   3. the pull request head or branch ref sha is missing or invalid, or they differ: recover;
 *   4. the pull request lists a path outside the composed paths, or a composed path has no readable patch or
 *      an unsupported status: recover, with those paths in `extraFiles`;
 *   5. the head file snapshot is unreadable (not an object, empty path key, or value neither string nor null)
 *      or contains paths outside the composed paths: recover, with unlisted head paths in `extraFiles`;
 *   6. the base comparison is unknown (missing or invalid `baseSha` or `currentBaseSha`) or the branch is
 *      behind the current base (`baseSha !== currentBaseSha`): recover;
 *   7. every composed path at the head equals the composed text and the pull request has a valid positive
 *      integer number: reuse (otherwise recover);
 *   8. the head differs from the composed text on the current base: recover.
 * Malformed input never yields reuse.
 *
 * @param {{path: string, composedFiles: Object<string,string>, existing: null|object}} input
 * @returns {{action: 'create'|'reuse'|'recover', pr: {number: number|null, url: string|null}|null,
 *   extraFiles: string[], reason: string, recovery: string|null}}
 */
export function planDefaultModelBranchReuse(input) {
  const existing = own(input, 'existing');
  // Rule 1.
  if (existing === null || existing === undefined) {
    return create(
      'no open save pull request; open a new branch from the current base with the composed change',
    );
  }
  if (!isRecord(existing))
    return recover(existing, 'the existing save pull request could not be read');

  // Rule 2. A draft cannot merge; an unknown draft state is treated the same way.
  const draft = own(existing, 'draft');
  if (draft === true) return recover(existing, 'the existing save pull request is a draft');
  if (draft !== false)
    return recover(existing, 'the draft state of the existing save pull request is unknown');

  // Rule 3. Both the pull request head and live branch ref must be valid SHAs and match.
  const headSha = shaOf(own(existing, 'headSha'));
  const branchRefSha = shaOf(own(existing, 'branchRefSha'));
  if (!headSha || !branchRefSha) {
    return recover(
      existing,
      'the head or branch ref of the existing save pull request could not be read',
    );
  }
  if (headSha !== branchRefSha) {
    return recover(
      existing,
      'the save branch moved away from the head of the existing save pull request',
    );
  }

  const composedFiles = own(input, 'composedFiles');
  const composedPaths = composedPathsOf(own(input, 'path'), composedFiles);
  if (!composedPaths)
    return recover(existing, 'the composed change could not be read; nothing to compare against');

  const files = own(existing, 'files');
  if (!Array.isArray(files)) {
    return recover(existing, 'the file list of the existing save pull request could not be read');
  }
  const filesByName = new Map();
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const filename = own(file, 'filename');
    if (typeof filename !== 'string' || !filename) {
      return recover(existing, 'the file list of the existing save pull request could not be read');
    }
    if (filesByName.has(filename)) {
      return recover(
        existing,
        'the file list of the existing save pull request names a file more than once',
      );
    }
    filesByName.set(filename, file);
  }

  const outside = [...filesByName.keys()].filter((name) => !composedPaths.includes(name));
  const unreadable = composedPaths.filter((p) => {
    const file = filesByName.get(p);
    return !file || !readablePatch(own(file, 'patch'));
  });
  const unsupportedStatus = composedPaths.filter((p) => {
    const file = filesByName.get(p);
    return Boolean(file) && !allowedStatus(own(file, 'status'));
  });

  // Rule 4.
  if (outside.length || unreadable.length || unsupportedStatus.length) {
    const parts = [];
    if (outside.length) parts.push('changes files outside the composed change (mixed diff)');
    if (unreadable.length) parts.push('has no readable diff for a composed file');
    if (unsupportedStatus.length) parts.push('has an unsupported file status for a composed file');
    return recover(existing, `the existing save pull request ${parts.join(' and ')}`, [
      ...outside,
      ...unreadable,
      ...unsupportedStatus,
    ]);
  }

  // Rule 5.
  const headFiles = own(existing, 'headFiles');
  if (!isRecord(headFiles)) {
    return recover(
      existing,
      'the head file snapshot of the existing save pull request could not be read',
    );
  }
  const headKeys = Object.keys(headFiles);
  for (const key of headKeys) {
    const value = headFiles[key];
    if (!key || (typeof value !== 'string' && value !== null)) {
      return recover(
        existing,
        'the head file snapshot of the existing save pull request could not be read',
      );
    }
  }
  const headOutside = headKeys.filter((key) => !composedPaths.includes(key));
  if (headOutside.length) {
    return recover(
      existing,
      'the head file snapshot of the existing save pull request contains paths outside the composed change',
      headOutside,
    );
  }

  // Rule 6: validate the base comparison before allowing reuse.
  const baseSha = shaOf(own(existing, 'baseSha'));
  const currentBaseSha = shaOf(own(existing, 'currentBaseSha'));
  const headDiffers = composedPaths.filter((p) => own(headFiles, p) !== composedFiles[p]);
  const mixed =
    'the existing save pull request head differs from the composed one-key change (mixed diff)';
  if (!baseSha || !currentBaseSha) {
    return recover(
      existing,
      headDiffers.length
        ? `${mixed} and its base comparison is unknown; it may carry unrelated base changes`
        : 'the existing save pull request base comparison is unknown; it may carry unrelated base changes',
    );
  }
  if (baseSha !== currentBaseSha) {
    return recover(
      existing,
      headDiffers.length
        ? `${mixed} and its branch is behind the current base; it may carry unrelated base changes`
        : 'the existing save pull request branch is behind the current base; it may carry unrelated base changes',
    );
  }

  // Rule 7.
  if (!headDiffers.length) {
    if (prOf(existing).number === null) {
      return recover(existing, 'the existing save pull request has no valid pull request number');
    }
    return reuse(
      existing,
      'the existing save pull request head equals the composed change, is based on the current base, and changes only the composed files',
    );
  }

  // Rule 8.
  return recover(
    existing,
    `${mixed} on the current base; pushing onto the same open branch is not assumed safe`,
  );
}
