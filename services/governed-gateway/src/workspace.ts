/** Workspace v1 is deliberately diagnostic-only. Content/action adapters must add
 * resource-aware authorization before new capabilities can be registered here. */
import type { PolicyDocument } from './types.js';

export const WORKSPACE_SERVERS: Record<string, 'google' | 'microsoft'> = {
  gmail: 'google',
  gdrive: 'google',
  outlook: 'microsoft',
  sharepoint: 'microsoft',
};
const DIAGNOSTICS: Record<string, string> = {
  gmail: 'gmail_status',
  gdrive: 'gdrive_status',
  outlook: 'outlook_whoami',
  sharepoint: 'sharepoint_status',
};
export interface WorkspaceContext {
  version: 1;
  actor: string;
  kind: 'persona' | 'workload';
  connection: string;
  purpose: 'diagnostics';
  revision: string;
}
export interface WorkspacePolicy {
  version: 1;
  enabled: boolean;
  revision: string;
  connections: Record<
    string,
    {
      provider: 'google' | 'microsoft';
      providerTenantId: string;
      state: 'setup' | 'ready' | 'disabled';
    }
  >;
  actors: Record<
    string,
    {
      kind: 'persona' | 'workload';
      connections: string[];
      capabilities: 'connection.inspect'[];
      purposes: 'diagnostics'[];
    }
  >;
}

const ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const id = (v: unknown): v is string => typeof v === 'string' && ID.test(v);
const keys = (v: Record<string, unknown>, names: string[]) =>
  Object.keys(v).length === names.length && names.every((k) => Object.hasOwn(v, k));
const list = (v: unknown, allowed: string[]): v is string[] =>
  Array.isArray(v) &&
  v.every((x) => typeof x === 'string' && allowed.includes(x)) &&
  new Set(v).size === v.length;

export function validWorkspaceContext(v: unknown): v is WorkspaceContext {
  return (
    record(v) &&
    keys(v, ['version', 'actor', 'kind', 'connection', 'purpose', 'revision']) &&
    v.version === 1 &&
    id(v.actor) &&
    ['persona', 'workload'].includes(String(v.kind)) &&
    id(v.connection) &&
    v.purpose === 'diagnostics' &&
    id(v.revision)
  );
}

export function validateWorkspacePolicy(v: unknown): WorkspacePolicy {
  if (
    !record(v) ||
    !keys(v, ['version', 'enabled', 'revision', 'connections', 'actors']) ||
    v.version !== 1 ||
    typeof v.enabled !== 'boolean' ||
    !id(v.revision) ||
    !record(v.connections) ||
    !record(v.actors)
  ) {
    throw new Error('invalid Workspace policy envelope');
  }
  for (const [name, c] of Object.entries(v.connections)) {
    if (
      !id(name) ||
      !record(c) ||
      !keys(c, ['provider', 'providerTenantId', 'state']) ||
      !['google', 'microsoft'].includes(String(c.provider)) ||
      !id(c.providerTenantId) ||
      !['setup', 'ready', 'disabled'].includes(String(c.state))
    )
      throw new Error('invalid Workspace connection');
  }
  for (const [name, a] of Object.entries(v.actors)) {
    if (
      !id(name) ||
      !record(a) ||
      !keys(a, ['kind', 'connections', 'capabilities', 'purposes']) ||
      !['persona', 'workload'].includes(String(a.kind)) ||
      !list(a.connections, Object.keys(v.connections)) ||
      !list(a.capabilities, ['connection.inspect']) ||
      !list(a.purposes, ['diagnostics'])
    )
      throw new Error('invalid Workspace actor grant');
  }
  return v as unknown as WorkspacePolicy;
}

/** Tokens carrying Workspace authority are never general-purpose tenant tokens.
 * Legacy tokens cannot access managed servers once a tenant opts into Workspace.
 * No MCP session/protocol passthrough yet: an old session could retain authority. */
export function workspaceDenial(
  policy: PolicyDocument,
  tenant: string,
  server: string,
  context: WorkspaceContext | undefined,
  method: string | undefined,
  parsed: unknown,
  pathExtra: boolean,
  session: boolean,
  persona: string | string[] | undefined,
): string | null {
  const t = policy.tenants[tenant];
  const managed = Object.hasOwn(WORKSPACE_SERVERS, server);
  if (context && !managed) return 'workspace-token-server';
  if (!managed || (!context && t?.workspace === undefined && !t?.workspaceError)) return null;
  if (t?.workspaceError) return 'workspace-policy-invalid';
  const p = t?.workspace;
  if (!p?.enabled) return 'workspace-disabled';
  if (!context) return 'workspace-identity-required';
  if (context.revision !== p.revision) return 'workspace-revision';
  if (persona !== undefined && (context.kind !== 'persona' || persona !== context.actor))
    return 'workspace-persona-mismatch';
  const actor = p.actors[context.actor];
  const connection = p.connections[context.connection];
  if (
    !actor ||
    actor.kind !== context.kind ||
    !actor.connections.includes(context.connection) ||
    !actor.purposes.includes(context.purpose)
  )
    return 'workspace-actor';
  if (
    !connection ||
    connection.state === 'disabled' ||
    connection.provider !== WORKSPACE_SERVERS[server]
  )
    return 'workspace-connection';
  if (
    !policy.workspaceCapabilities?.includes('connection.inspect') ||
    !actor.capabilities.includes('connection.inspect')
  )
    return 'workspace-capability';
  if (
    method !== 'POST' ||
    pathExtra ||
    session ||
    !record(parsed) ||
    !keys(parsed, ['jsonrpc', 'id', 'method', 'params']) ||
    parsed.jsonrpc !== '2.0' ||
    !(
      typeof parsed.id === 'string' ||
      (typeof parsed.id === 'number' && Number.isFinite(parsed.id))
    ) ||
    parsed.method !== 'tools/call' ||
    !record(parsed.params) ||
    !keys(parsed.params, ['name', 'arguments']) ||
    parsed.params.name !== DIAGNOSTICS[server] ||
    !record(parsed.params.arguments) ||
    Object.keys(parsed.params.arguments).length !== 0
  )
    return 'workspace-operation-unavailable';
  return null;
}
