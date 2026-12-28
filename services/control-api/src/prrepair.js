// Hub-agent repair of an open pull request (POST /api/runners with `pull`).
// The class is recomputed from the files on the current head plus the fix
// paths. Green and class a (yellow) may be repaired. Class b, core, and any
// unlisted path stay human-only, including a fix that would loosen a tool
// allowlist or a policy file.

import { HttpError } from './http.js';
import { colourOf } from './mergeclasses.js';

/**
 * @param {object} o
 * @param {string} o.repo owner/repo
 * @param {string[]} o.files paths on the current head
 * @param {Array<{path?: string}>} o.ops edit ops the brief would apply
 * @param {object} o.policy normalized merge-classes policy
 */
export function assertRepairColour({ repo, files, ops, policy }) {
  const current = colourOf(repo, files, policy);
  if (!files?.length || current.colour === 'red') {
    throw new HttpError(
      403,
      `repair refused: pull request class ${current.mergeClass} is red. A hub agent repairs green and class a (yellow) only`,
    );
  }
  const opPaths = (Array.isArray(ops) ? ops : [])
    .map((op) => String(op?.path || ''))
    .filter(Boolean);
  const combined = colourOf(repo, [...files, ...opPaths], policy);
  if (combined.colour === 'red') {
    throw new HttpError(
      403,
      `repair refused: the fix would make this pull request class ${combined.mergeClass} (red). Tool allowlists and policies stay human-only`,
    );
  }
  return { current, combined };
}
