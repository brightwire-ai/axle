// Bootstrap operator credential only. Human/workload exchange will use a registry;
// an ordinary tenant/sidecar token must never choose its own Workspace actor.
import { HttpError } from './http.js';

export function validateWorkspaceContext(value) {
  const names = ['version', 'actor', 'kind', 'connection', 'purpose', 'revision'];
  const id = (s) => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(s);
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== names.length ||
    !names.every((n) => Object.hasOwn(value, n)) ||
    value.version !== 1 ||
    !id(value.actor) ||
    !['persona', 'workload'].includes(value.kind) ||
    !id(value.connection) ||
    value.purpose !== 'diagnostics' ||
    !id(value.revision)
  ) {
    throw new HttpError(400, 'invalid Workspace diagnostic context');
  }
  return { ...value };
}
