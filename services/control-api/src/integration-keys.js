// Integration credential keys a person may enter (secret entry, POST /api/secrets/:name/value, rule (b)).
// One list per MCP server, copied from `spec.credentials.keys` of services/mcp/<server>/tools.yaml (the same manifests
// the axle-hub chart reads to render one ExternalSecret per int--<server>--<slug>--<KEY>). The Control API image does
// not ship the manifests, so the lists live here; test/integration_keys.test.js reads every manifest and fails on drift.
// Planka per-persona keys (`personaKeys`, minted by the Planka module hook) are deliberately absent: a person does not
// type them. Whether a server is live at all still comes from the fleet MCP catalog (hub/values.yaml mcp.servers).

export const INTEGRATION_KEYS = Object.freeze({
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

/** True when `key` is a declared credential key of `server`. */
export function isIntegrationKey(server, key) {
  return Object.hasOwn(INTEGRATION_KEYS, server) && INTEGRATION_KEYS[server].includes(key);
}
