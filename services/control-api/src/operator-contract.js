// OP10 human permission contract (docs/prd/it-operator-prd.md 5.1).
// Launch clients are callers, never roles. Planned rows are gaps, not routes.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const raw = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../operator-contract.json'), 'utf8'),
);

const CONFIRMATIONS = new Set(['none', 'f18']);
const BINDINGS = new Set(['hub', 'tenant', 'record']);
const STATUSES = new Set(['implemented', 'planned', 'edge']);

function fail(message) {
  throw new Error(`operator contract: ${message}`);
}

function check(contract) {
  if (!Array.isArray(contract.launchClients) || contract.launchClients.length < 1)
    fail('launchClients');
  if (contract.launchClients.some((c) => c in (contract.roles || {})))
    fail('a launch client must not be a role');
  const ids = new Set();
  const routes = new Set();
  for (const op of contract.operations || []) {
    if (!op.id || ids.has(op.id)) fail(`duplicate or missing id ${op.id}`);
    ids.add(op.id);
    if (!STATUSES.has(op.status)) fail(`${op.id} status`);
    if (!CONFIRMATIONS.has(op.confirmation)) fail(`${op.id} confirmation`);
    if (!op.tool || !op.scope) fail(`${op.id} tool/scope`);
    if (contract.forbiddenScopes.includes(op.scope))
      fail(`${op.id} uses forbidden scope ${op.scope}`);
    if (op.status === 'implemented') {
      if (!op.method || !op.pattern || !BINDINGS.has(op.binding)) fail(`${op.id} route`);
      const key = `${op.method} ${op.pattern}`;
      if (routes.has(key)) fail(`duplicate route ${key}`);
      routes.add(key);
    } else if (op.status === 'edge') {
      if (op.method || op.pattern || op.confirmation !== 'none')
        fail(`${op.id} edge tools are local reads`);
    } else if (op.method || op.pattern || !op.gap) {
      fail(`${op.id} planned rows have no route and must name a gap`);
    }
  }
  return contract;
}

export const operatorContract = Object.freeze(check(raw));

export function routeKey(op) {
  return `${op.method} ${op.pattern}`;
}

export function implementedOperations() {
  return operatorContract.operations.filter((op) => op.status === 'implemented');
}

export function plannedOperations() {
  return operatorContract.operations.filter((op) => op.status === 'planned');
}

/** Tools the MCP edge serves itself. They are not Control API routes. */
export function edgeOperations() {
  return operatorContract.operations.filter((op) => op.status === 'edge');
}

/** Every implemented contract route, in HUMAN_ROUTES form. */
export function implementedRouteMap() {
  return Object.freeze(
    Object.fromEntries(implementedOperations().map((op) => [routeKey(op), op.binding])),
  );
}
