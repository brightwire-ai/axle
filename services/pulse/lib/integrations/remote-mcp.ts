/**
 * Shared types, presets, validation, and Control API BFF client for Remote MCP Server
 * integrations in Pulse (docs/plan/remote-mcp-integrations-plan.md, U5).
 */

import type { PodStatus } from '@/components/status-badge';

export type RemoteMcpAuthType = 'none' | 'bearer' | 'oauth2' | 'axle-observer';
export type RemoteMcpMode = 'read-only' | 'read-write';
export type RemoteMcpStatus = 'active' | 'pending_approval' | 'needs_reauth' | 'disabled';

export interface RemoteMcpDiscoveredTool {
  name: string;
  description: string;
  readOnly: boolean;
  reason?: string;
}

export interface RemoteMcpConnector {
  id: string;
  slug: string;
  name: string;
  url: string;
  host: string;
  authType: RemoteMcpAuthType;
  hasSecret: boolean;
  mode: RemoteMcpMode;
  allowedTools: string[];
  allowedPersonas: string[];
  discoveredTools: RemoteMcpDiscoveredTool[];
  status: RemoteMcpStatus;
  createdBy?: string | null;
  approvedBy?: string | null;
  lastCheckedAt?: string | null;
  lastError?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface RemoteMcpDiscoverResult {
  url: string;
  host: string;
  hostAllowed: boolean;
  requiresAuth: boolean;
  authHint: {
    type: RemoteMcpAuthType;
    axleObserverConsentUrl: string | null;
    oauthResource: string | null;
  };
  tools: RemoteMcpDiscoveredTool[];
  readOnlyCount: number;
  writeCount: number;
}

export interface RemoteMcpPreset {
  id: string;
  label: string;
  defaultName: string;
  urlPlaceholder: string;
  defaultUrl: string;
  suggestedAuth: RemoteMcpAuthType;
  note: string;
}

export const REMOTE_MCP_URL = '/api/admin/integrations/remote-mcp';
export const CONNECTOR_ID_RE = /^rmcp_[a-f0-9]{16}$/;
export const CONNECTOR_NAME_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;

/** Standard public remote MCP server presets (generic placeholders only — no tenant names). */
export const REMOTE_MCP_PRESETS: readonly RemoteMcpPreset[] = Object.freeze([
  {
    id: 'github',
    label: 'GitHub MCP',
    defaultName: 'github-ro',
    urlPlaceholder: 'https://api.githubcopilot.com/mcp/',
    defaultUrl: 'https://api.githubcopilot.com/mcp/',
    suggestedAuth: 'bearer',
    note: 'Read issues, pull requests, and repository metadata via GitHub MCP.',
  },
  {
    id: 'linear',
    label: 'Linear',
    defaultName: 'linear-ro',
    urlPlaceholder: 'https://mcp.linear.app/mcp',
    defaultUrl: 'https://mcp.linear.app/mcp',
    suggestedAuth: 'oauth2',
    note: 'Read Linear issues, projects, and cycles.',
  },
  {
    id: 'notion',
    label: 'Notion',
    defaultName: 'notion-ro',
    urlPlaceholder: 'https://mcp.notion.com/mcp',
    defaultUrl: 'https://mcp.notion.com/mcp',
    suggestedAuth: 'oauth2',
    note: 'Search and read shared Notion pages.',
  },
  {
    id: 'sentry',
    label: 'Sentry',
    defaultName: 'sentry-ro',
    urlPlaceholder: 'https://mcp.sentry.dev/mcp',
    defaultUrl: 'https://mcp.sentry.dev/mcp',
    suggestedAuth: 'bearer',
    note: 'Inspect Sentry issues and error traces.',
  },
  {
    id: 'axle-hub',
    label: 'Axle Hub',
    defaultName: 'axle-hub-ro',
    urlPlaceholder: 'https://hub.example.com/mcp',
    defaultUrl: '',
    suggestedAuth: 'axle-observer',
    note: 'Connect to another Axle Hub with read-only observer access.',
  },
  {
    id: 'custom',
    label: 'Custom URL',
    defaultName: '',
    urlPlaceholder: 'https://mcp.example.com/mcp',
    defaultUrl: '',
    suggestedAuth: 'bearer',
    note: 'Connect any HTTPS Streamable HTTP MCP server.',
  },
]);

export function statusBadgeFor(status: RemoteMcpStatus): { status: PodStatus; label: string } {
  switch (status) {
    case 'active':
      return { status: 'healthy', label: 'active' };
    case 'pending_approval':
      return { status: 'unknown', label: 'pending approval' };
    case 'needs_reauth':
      return { status: 'down', label: 'needs sign-in' };
    case 'disabled':
      return { status: 'unknown', label: 'disabled' };
    default:
      return { status: 'unknown', label: String(status) };
  }
}

export function defaultSelectedReadOnlyTools(tools: readonly RemoteMcpDiscoveredTool[]): string[] {
  return tools.filter((t) => t.readOnly).map((t) => t.name);
}

export function validateRemoteMcpInput(input: {
  name: string;
  url: string;
  authType: RemoteMcpAuthType;
  bearerToken?: string;
}): string | null {
  const name = input.name.trim().toLowerCase();
  if (!CONNECTOR_NAME_RE.test(name)) {
    return 'Connector name must be 2–32 lowercase letters, numbers, or hyphens.';
  }
  let parsed: URL;
  try {
    parsed = new URL(input.url.trim());
  } catch {
    return 'Enter a valid HTTPS MCP server URL.';
  }
  if (parsed.protocol !== 'https:') {
    return 'Remote MCP servers must use https://.';
  }
  if (input.authType === 'bearer' && !(input.bearerToken ?? '').trim()) {
    return 'Enter a bearer token / API key or switch authentication mode.';
  }
  return null;
}

export function scrubRemoteMcpError(raw: string): string {
  return raw.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').slice(0, 240);
}
