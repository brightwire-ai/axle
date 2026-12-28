/**
 * Integration credentials a spoke admin may enter on Admin -> Integrations (secret entry, Casey 2026-10-09; Integrations
 * PRD D1). Client-safe: names and labels only, no imports.
 *
 * KEYS is a copy of the Control API catalog (services/control-api/src/integration-keys.js INTEGRATION_KEYS, itself
 * copied from each services/mcp/<server>/tools.yaml `spec.credentials.keys`); lib/__tests__/integration-credentials.test.ts
 * imports that file and fails on drift. Each key becomes `int--<server>--<tenant slug>--<KEY>`, exactly as declared.
 *
 * Which servers a tenant enters for itself: TENANT_CREDENTIAL_SERVERS. The rest are platform plumbing a hub admin
 * sets (HUB_ONLY_SERVERS: the hub's AWS / Cloudflare accounts, the hub mail sender, the hub chat bot, Planka keys the
 * module mints). Every catalog server must be in exactly one of the two lists (the same test checks it). The Control
 * API decides again: the server must be in the fleet MCP catalog, and the name must carry this tenant's slug.
 */

export const INTEGRATION_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  akaunting: Object.freeze(['EMAIL', 'PASS', 'COMPANY']),
  aws: Object.freeze([
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
    'AWS_DEFAULT_REGION',
    'AWS_ROUTE53_HOSTED_ZONE_ID',
  ]),
  cloudflare: Object.freeze([
    'CLOUDFLARE_API_TOKEN',
    'CLOUDFLARE_ACCOUNT_ID',
    'CLOUDFLARE_ZONE_ID',
  ]),
  crm: Object.freeze(['API_KEY', 'URL']),
  fireflies: Object.freeze(['FIREFLIES_API_KEY']),
  gdrive: Object.freeze([
    'SERVICE_ACCOUNT_JSON',
    'DWD_GSA_EMAIL',
    'DWD_SUBJECT',
    'FOLDER_ALLOWLIST',
    'AUTH_PROFILE',
    'DEFAULT_SHARE_DOMAIN',
    'DEFAULT_SHARE_ROLE',
    'MEET_ORGANIZERS',
  ]),
  github: Object.freeze([
    'GITHUB_TOKEN',
    'APP_ID',
    'INSTALLATION_ID',
    'PRIVATE_KEY',
    'ORGS',
    'REPOS',
  ]),
  gmail: Object.freeze(['DWD_GSA_EMAIL', 'MAILBOXES']),
  mail: Object.freeze(['FROM_ADDRESS', 'FROM_NAME']),
  mattermost: Object.freeze(['BOT_TOKEN', 'CHANNEL_ALLOWLIST', 'PUBLIC_URL']),
  mercury: Object.freeze(['MERCURY_BANK_TOKEN', 'MERCURY_API_TOKEN']),
  'ms-teams': Object.freeze(['TENANT_ID', 'CLIENT_ID', 'CLIENT_SECRET']),
  outlook: Object.freeze(['TENANT_ID', 'CLIENT_ID', 'CLIENT_SECRET']),
  planka: Object.freeze(['API_KEY', 'URL']),
  serpapi: Object.freeze(['SERPAPI_API_KEY']),
  sharepoint: Object.freeze([
    'TENANT_ID',
    'CLIENT_ID',
    'CLIENT_SECRET',
    'FEDERATED_GSA_EMAIL',
    'SITE_ALLOWLIST',
    'ANONYMOUS_LINKS_ENABLED',
  ]),
  sign: Object.freeze(['DOCUMENSO_API_TOKEN']),
});

export interface CredentialServer {
  server: string;
  /** Provider family shown as the group heading. */
  provider: 'Microsoft 365' | 'Google Workspace' | 'Other';
  label: string;
  keys: readonly string[];
}

/** Servers whose credentials belong to the tenant, in display order. */
export const TENANT_CREDENTIAL_SERVERS: readonly CredentialServer[] = Object.freeze(
  (
    [
      ['outlook', 'Microsoft 365', 'Outlook mail and calendar'],
      ['sharepoint', 'Microsoft 365', 'SharePoint and OneDrive'],
      ['ms-teams', 'Microsoft 365', 'Microsoft Teams'],
      ['gmail', 'Google Workspace', 'Gmail'],
      ['gdrive', 'Google Workspace', 'Google Drive'],
      ['akaunting', 'Other', 'Books (Akaunting)'],
      ['crm', 'Other', 'CRM'],
      ['github', 'Other', 'GitHub (customer-owned orgs)'],
      ['fireflies', 'Other', 'Fireflies meeting notes'],
      ['mercury', 'Other', 'Mercury banking'],
      ['serpapi', 'Other', 'Web search (SerpApi)'],
    ] as const
  ).map(([server, provider, label]) =>
    Object.freeze({ server, provider, label, keys: INTEGRATION_KEYS[server] }),
  ),
);

/** Catalog servers a spoke never enters for itself (hub-level plumbing). */
export const HUB_ONLY_SERVERS: readonly string[] = Object.freeze([
  'aws',
  'cloudflare',
  'mail',
  'mattermost',
  'planka',
  'sign',
]);

export function tenantCredentialServer(server: unknown): CredentialServer | null {
  return typeof server === 'string'
    ? (TENANT_CREDENTIAL_SERVERS.find((s) => s.server === server) ?? null)
    : null;
}

/** The Secret Manager name a key is written to. */
export function credentialSecretName(server: string, slug: string, key: string): string {
  return `int--${server}--${slug}--${key}`;
}

/** Plain-language copy shared by the form and its tests. */
export const CREDENTIALS_WRITE_ONLY =
  'Values are write-only: nobody can view them in Pulse after saving.';
export const CREDENTIALS_VIEWER_NOTICE =
  'Only Pulse admins who are spoke admins of this workspace can enter integration credentials.';

/** What the credential forms may do for this person (computed on the server by credential-gate.ts; no token). */
export interface CredentialGate {
  enabled: boolean;
  reason?: string;
  signIn?: string;
}
