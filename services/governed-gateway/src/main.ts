import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import {
  type AuditSink,
  configuredSpecialistAuditSink,
  HttpAuditSink,
  MultiSink,
  StdoutAuditSink,
} from './audit.js';
import { parsePlankaH2Enabled, ReloadableJson, validatePolicy, validateTokens } from './config.js';
import { TenantJwtVerifier } from './jwt.js';
import { RemoteMcpBrokerClient } from './remote-mcp.js';
import { SpecialistRoster } from './roster.js';
import { createGateway } from './server.js';
import { TenantSigner } from './signing.js';

const PORT = parseInt(process.env.PORT ?? '8080', 10);
const POLICY_FILE = process.env.POLICY_FILE ?? '/etc/governed-gateway/policy/policy.json';
const TOKENS_FILE = process.env.TENANT_TOKENS_FILE ?? '/etc/governed-gateway/tokens/tokens.json';
const SIGNING_KEY_FILE = process.env.SIGNING_KEY_FILE ?? '';
// Control API tenant-JWT public key(s): one PEM per file, or several PEMs in one file.
const TENANT_JWT_PUBLIC_KEY_FILE = process.env.TENANT_JWT_PUBLIC_KEY_FILE ?? '';
// Runtime specialists (docs/plan/runtime-specialists-plan.md). Unset: fleet personas only.
const SPECIALIST_ROSTER_URL = process.env.SPECIALIST_ROSTER_URL ?? '';
const SPECIALIST_ROSTER_TOKEN_FILE = process.env.SPECIALIST_ROSTER_TOKEN_FILE ?? '';
const SPECIALIST_ENFORCEMENT_ENABLED = process.env.SPECIALIST_ENFORCEMENT_ENABLED === 'true';
// Rolling-upgrade opt-in for emitting h2 actor headers to mcp-planka; default off.
const PLANKA_H2_ENABLED = parsePlankaH2Enabled(process.env);
// Dynamic Remote MCP Server proxy (PRD remote-mcp-integrations, U4); off by default.
const REMOTE_MCP_ENABLED = process.env.REMOTE_MCP_ENABLED === 'true';
const REMOTE_MCP_BROKER_URL = process.env.REMOTE_MCP_BROKER_URL ?? '';
const REMOTE_MCP_BROKER_TOKEN_FILE = process.env.REMOTE_MCP_BROKER_TOKEN_FILE ?? '';
const REMOTE_MCP_BROKER_SECRET_FILE = process.env.REMOTE_MCP_BROKER_SECRET_FILE ?? '';

// Guard configuration this image cannot read fails closed for the tenants it concerns (guards.ts)
// and is logged on every reload that still carries it; the rest of the policy loads.
const policy = new ReloadableJson(
  POLICY_FILE,
  (raw) =>
    validatePolicy(raw, (problem) =>
      console.error(
        JSON.stringify({
          type: 'axle.gateway',
          level: 'error',
          msg: 'policy extension not understood; refusing affected operations',
          problem,
        }),
      ),
    ),
  1_000,
  Date.now,
  true,
);
const tokens = new ReloadableJson(TOKENS_FILE, validateTokens);

const sinks: AuditSink[] = [new StdoutAuditSink()];
const AUDIT_SINK_URL = process.env.AUDIT_SINK_URL ?? '';
const AUDIT_SINK_TOKEN_FILE = process.env.AUDIT_SINK_TOKEN_FILE ?? '';
if (AUDIT_SINK_URL) {
  const bearer =
    AUDIT_SINK_TOKEN_FILE && existsSync(AUDIT_SINK_TOKEN_FILE)
      ? readFileSync(AUDIT_SINK_TOKEN_FILE, 'utf8').trim()
      : undefined;
  sinks.push(new HttpAuditSink(AUDIT_SINK_URL, bearer));
}
const specialistAuditSink = configuredSpecialistAuditSink(process.env);
if (specialistAuditSink) sinks.push(specialistAuditSink);

let signer: TenantSigner | null = null;
if (SIGNING_KEY_FILE) {
  if (!existsSync(SIGNING_KEY_FILE)) {
    console.error(
      JSON.stringify({
        type: 'axle.gateway',
        level: 'error',
        msg: 'SIGNING_KEY_FILE set but missing',
        file: SIGNING_KEY_FILE,
      }),
    );
    process.exit(1);
  }
  signer = new TenantSigner(readFileSync(SIGNING_KEY_FILE, 'utf8'));
}

// Dual-mode auth: hashed tokens (tokens.json) and Control API JWTs verified
// with the public key; re-read when the mounted Secret changes (mtime).
let jwtVerifier: TenantJwtVerifier | null = null;
let jwtMtime = -1;
let jwtLastCheck = 0;
function currentJwtVerifier(): TenantJwtVerifier | null {
  if (!TENANT_JWT_PUBLIC_KEY_FILE) return null;
  const t = Date.now();
  if (jwtVerifier && t - jwtLastCheck < 10_000) return jwtVerifier;
  jwtLastCheck = t;
  try {
    const st = statSync(TENANT_JWT_PUBLIC_KEY_FILE);
    if (st.mtimeMs !== jwtMtime) {
      const pems = readFileSync(TENANT_JWT_PUBLIC_KEY_FILE, 'utf8')
        .split(/(?<=-----END PUBLIC KEY-----)\s*/)
        .map((p) => p.trim())
        .filter(Boolean);
      jwtVerifier = new TenantJwtVerifier(pems);
      jwtMtime = st.mtimeMs;
    }
  } catch (e) {
    console.error(
      JSON.stringify({
        type: 'axle.gateway',
        level: 'error',
        msg: 'tenant JWT public key unreadable',
        file: TENANT_JWT_PUBLIC_KEY_FILE,
        err: String((e as Error).message),
      }),
    );
  }
  return jwtVerifier;
}
currentJwtVerifier();

let specialistRoster: SpecialistRoster | null = null;
if (SPECIALIST_ROSTER_URL) {
  if (!SPECIALIST_ROSTER_TOKEN_FILE || !existsSync(SPECIALIST_ROSTER_TOKEN_FILE)) {
    console.error(
      JSON.stringify({
        type: 'axle.gateway',
        level: 'error',
        msg: 'SPECIALIST_ROSTER_URL set but the token file is missing; specialist personas stay refused',
        file: SPECIALIST_ROSTER_TOKEN_FILE,
      }),
    );
  } else {
    const token = readFileSync(SPECIALIST_ROSTER_TOKEN_FILE, 'utf8').trim();
    if (!token) {
      console.error(
        JSON.stringify({
          type: 'axle.gateway',
          level: 'error',
          msg: 'specialist roster token is empty; specialist personas stay refused',
        }),
      );
    } else {
      specialistRoster = new SpecialistRoster(SPECIALIST_ROSTER_URL, token);
    }
  }
}

let remoteMcpBroker: RemoteMcpBrokerClient | null = null;
if (REMOTE_MCP_ENABLED && REMOTE_MCP_BROKER_URL) {
  const bearerToken =
    REMOTE_MCP_BROKER_TOKEN_FILE && existsSync(REMOTE_MCP_BROKER_TOKEN_FILE)
      ? readFileSync(REMOTE_MCP_BROKER_TOKEN_FILE, 'utf8').trim()
      : undefined;
  const brokerSecret =
    REMOTE_MCP_BROKER_SECRET_FILE && existsSync(REMOTE_MCP_BROKER_SECRET_FILE)
      ? readFileSync(REMOTE_MCP_BROKER_SECRET_FILE, 'utf8').trim()
      : undefined;
  remoteMcpBroker = new RemoteMcpBrokerClient(REMOTE_MCP_BROKER_URL, {
    bearerToken,
    brokerSecret,
  });
}

const handle = createGateway({
  policy: () => policy.get(),
  tokens: () => tokens.get(),
  audit: new MultiSink(sinks),
  signer,
  jwt: TENANT_JWT_PUBLIC_KEY_FILE ? currentJwtVerifier : null,
  defaultRateLimitPerMinute: parseInt(process.env.DEFAULT_RATE_LIMIT_PER_MINUTE ?? '120', 10),
  specialistRoster,
  specialistEnforcementEnabled: SPECIALIST_ENFORCEMENT_ENABLED,
  plankaH2Enabled: PLANKA_H2_ENABLED,
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  runtimePersonas: specialistRoster ? (tenant) => specialistRoster!.ids(tenant) : undefined,
  remoteMcpEnabled: REMOTE_MCP_ENABLED,
  remoteMcpBroker,
});

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error(
      JSON.stringify({
        type: 'axle.gateway',
        level: 'error',
        msg: 'handler failure',
        err: String(e?.message ?? e),
      }),
    );
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32603, message: 'internal error' },
        }),
      );
    } else res.end();
  });
});
server.keepAliveTimeout = 65_000;
server.listen(PORT, () => {
  const p = policy.get();
  const t = tokens.get();
  console.log(
    JSON.stringify({
      type: 'axle.gateway',
      level: 'info',
      msg: 'listening',
      port: PORT,
      servers: p ? Object.keys(p.servers) : [],
      tenants: t ? Object.keys(t).length : 0,
      policyError: policy.error,
      tokensError: tokens.error,
      signing: !!signer,
      tenantJwt: TENANT_JWT_PUBLIC_KEY_FILE
        ? { file: TENANT_JWT_PUBLIC_KEY_FILE, keys: currentJwtVerifier()?.keyCount ?? 0 }
        : null,
      specialistRoster: specialistRoster ? 'on' : 'off',
      specialistEnforcement: SPECIALIST_ENFORCEMENT_ENABLED ? 'on' : 'off',
      plankaH2: PLANKA_H2_ENABLED ? 'on' : 'off',
      auditSink: AUDIT_SINK_URL ? 'stdout+http' : 'stdout',
      specialistAuditSink: specialistAuditSink ? 'on' : 'off',
    }),
  );
});
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
