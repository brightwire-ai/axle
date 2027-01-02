/**
 * mcp-mail: Axle MCP server package that lets a spoke persona answer inbound
 * email (and, when enabled, start new threads) through the platform Mailgun
 * account, from the tenant's standard address or a verified alias.
 *
 * Runs hub-side in the platform namespace behind the governed gateway, which is
 * the only pod allowed to reach it. The gateway authenticates the tenant token,
 * enforces tool policy and risk tiers, and sets X-Axle-Tenant; this server
 * derives the sending domain and from address from that slug (credsFor) and
 * nothing else. Cross-tenant sending is structurally impossible: the domain
 * comes from the resolved slug, never from a caller argument.
 *
 * Tools and tiers: tools.yaml (package contract, PRD 14). Sends are additionally
 * gated by MAIL_SEND_ENABLED (kill switch) and, for new messages,
 * MAIL_NEW_MESSAGE_ENABLED (fail closed); recipients pass deny patterns
 * (agent-to-agent loops, machine senders) and the optional domain allowlist
 * (MAIL_ALLOWED_RECIPIENT_DOMAINS, optionally narrowed by a per-tenant file
 * under MCP_TENANT_POLICY_DIR); daily per-tenant quota and size caps apply
 * (policy.ts, tenant-policy.ts).
 *
 * Endpoints:
 *   GET  /healthz   -> 200 (no tenant)
 *   POST /mcp       -> Streamable HTTP MCP (X-Axle-Tenant required)
 */

import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, { type Request, type Response } from 'express';
import { z } from 'zod';
import { createMailgunFromEnv, type FetchLike, type MailgunClient } from './mailgun.js';
import {
  buildReferences,
  DailyQuotaTracker,
  formatFrom,
  loadMailPolicy,
  MAIL_SEND_QUOTA,
  type MailPolicy,
  normalizeMessageId,
  redactSecrets,
  replySubject,
  SafetyError,
  type SendKind,
  sendGateMessage,
  validateBody,
  validateRecipients,
  validateSubject,
} from './policy.js';
import { TenantHeader } from './tenant-header.js';
import {
  effectiveMailPolicy,
  type TenantPolicySource,
  tenantPolicyGate,
  tenantPolicySourceFromEnv,
} from './tenant-policy.js';
import {
  DirCredSource,
  EnvCredSource,
  type TenantMailIdentity,
  TenantResolver,
} from './tenants.js';

export const VERSION = '0.1.0';
export const TOOL_NAMES = ['mail_status', 'mail_send_reply', 'mail_send'] as const;

export const NOT_CONFIGURED_MESSAGE =
  'mail is not configured on the platform: MAILGUN_API_KEY / MAILGUN_API_KEY_FILE is not set; refusing without calling Mailgun';

function ok(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}
function err(text: string) {
  return { content: [{ type: 'text' as const, text }], isError: true };
}

function safeErr(e: unknown): string {
  if (e instanceof SafetyError) return e.message;
  const msg = e instanceof Error ? e.message : String(e);
  return String(redactSecrets(msg));
}

/** Text summary for mail_status. Contains no key and no recipient data. */
export function statusSummary(
  id: TenantMailIdentity,
  policy: MailPolicy,
  sendsToday: number,
  mailgunConfigured: boolean,
): string {
  const allowed = policy.allowedRecipientDomains;
  const lines = [
    `tenant: ${id.slug}`,
    `fromAddress: ${id.fromAddress}`,
    `fromName: ${id.fromName}`,
    `sendingDomain: ${id.domain}`,
    `aliasConfigured: ${id.aliased}`,
    `domainOverride: ${id.domainOverride}`,
    `mailgunConfigured: ${mailgunConfigured}`,
    `sendEnabled: ${policy.sendEnabled}`,
    `newMessageEnabled: ${policy.newMessageEnabled}`,
    `mailSendsToday: ${sendsToday}`,
    `maxSendsPerDay: ${policy.maxSendsPerDay}`,
    `remainingDailyQuota: ${Math.max(0, policy.maxSendsPerDay - sendsToday)}`,
    `maxRecipients: ${policy.maxRecipients}`,
    `maxBodyChars: ${policy.maxBodyChars}`,
    `maxSubjectChars: ${policy.maxSubjectChars}`,
    `allowedRecipientDomains: ${
      !policy.allowedRecipientDomainsEnforced
        ? '(any)'
        : allowed.length === 0
          ? '(none)'
          : allowed.length <= 8
            ? allowed.join(',')
            : `(${allowed.length} entries)`
    }`,
    `deniedRecipientPatterns: ${policy.deniedRecipientPatterns.length}`,
  ];
  return lines.join('\n');
}

export interface ServerDeps {
  resolver: TenantResolver;
  policy: MailPolicy;
  quotas: DailyQuotaTracker;
  /** null = platform key missing; every send answers NOT_CONFIGURED_MESSAGE. */
  mailgun: MailgunClient | null;
  /** Audit sink (one JSON line per send); defaults to console.log. */
  audit?: (line: string) => void;
  /** Per-tenant policy files; defaults to no tenant policies (env allowlist only). */
  tenantPolicies?: TenantPolicySource;
}

export function buildMcpServer(slug: string, deps: ServerDeps): McpServer {
  const { resolver, policy, quotas } = deps;
  const tenantPolicies = deps.tenantPolicies ?? tenantPolicySourceFromEnv({});
  const audit = deps.audit ?? ((line: string) => console.log(line));

  function policyForTenant(): ReturnType<typeof effectiveMailPolicy> | { error: string } {
    const st = tenantPolicies.load(slug);
    const blocked = tenantPolicyGate(st, slug, 'this request');
    if (blocked) return { error: blocked };
    return effectiveMailPolicy(policy, st);
  }
  const mcp = new McpServer({ name: 'mcp-mail', version: VERSION });
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const server = mcp as any;

  async function doSend(
    tool: string,
    kind: SendKind,
    a: {
      to: unknown;
      cc?: unknown;
      subject: unknown;
      text: unknown;
      html?: unknown;
      inReplyTo?: unknown;
      references?: unknown;
    },
  ) {
    const gate = sendGateMessage(policy, kind);
    if (gate) return err(gate);
    if (!deps.mailgun) return err(NOT_CONFIGURED_MESSAGE);
    const resolved = policyForTenant();
    if ('error' in resolved) return err(resolved.error);
    const identity = resolver.credsFor(slug);
    // Validate everything before burning quota or touching the network.
    const { to, cc } = validateRecipients(a.to, a.cc, resolved, identity.fromAddress);
    const subjectRaw = validateSubject(a.subject, resolved);
    const subject = kind === 'reply' ? replySubject(subjectRaw) : subjectRaw;
    if (subject.length > resolved.maxSubjectChars) {
      throw new SafetyError(
        `subject length ${subject.length} exceeds MAIL_MAX_SUBJECT_CHARS (${resolved.maxSubjectChars}) after the Re: prefix`,
      );
    }
    const body = validateBody(a.text, a.html, resolved);
    let inReplyTo: string | undefined;
    let references: string | undefined;
    if (kind === 'reply') {
      inReplyTo = normalizeMessageId(a.inReplyTo, 'inReplyTo');
      references = buildReferences(a.references, inReplyTo);
    }
    quotas.consume(slug, MAIL_SEND_QUOTA, resolved.maxSendsPerDay);
    const result = await deps.mailgun.send(identity.domain, {
      from: formatFrom(identity.fromName, identity.fromAddress),
      to,
      cc,
      subject,
      text: body.text,
      html: body.html,
      inReplyTo,
      references,
      autoSubmitted: kind === 'reply' ? 'auto-replied' : 'auto-generated',
      tenant: slug,
    });
    audit(
      JSON.stringify({
        type: 'mcp.mutation',
        tenant: slug,
        tool,
        recipients: to.length + cc.length,
        domain: identity.domain,
        inReplyTo: kind === 'reply',
        mailgunId: result.id,
      }),
    );
    return ok(
      `sent id=${result.id || '?'} recipients=${to.length + cc.length} from=${identity.fromAddress}${inReplyTo ? ' inReplyTo=set' : ''}`,
    );
  }

  server.registerTool(
    'mail_status',
    {
      description:
        "WHAT: Return THIS spoke's resolved tenant slug, the from address and display name in effect, the Mailgun sending domain, whether sending and new messages are enabled, remaining daily send quota and whether the platform Mailgun key is configured (never the key). " +
        'WHEN to use: Confirm which address a reply will come from, check quota before replying, see the effective allowedRecipientDomains for this tenant, or debug wiring. Makes no upstream call. ' +
        'WHEN NOT: Does not read mail. Do not use to retrieve credentials; secrets are never returned.',
      inputSchema: {},
    },
    async () => {
      try {
        const resolved = policyForTenant();
        if ('error' in resolved) return err(resolved.error);
        const identity = resolver.credsFor(slug);
        return ok(
          statusSummary(
            identity,
            resolved,
            quotas.get(slug, MAIL_SEND_QUOTA),
            deps.mailgun !== null,
          ),
        );
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'mail_send_reply',
    {
      description:
        "WHAT: Reply to ONE inbound email from this tenant's agent address via Mailgun. Threads the reply (In-Reply-To + References), prefixes the subject with 'Re: ' when missing, stamps Auto-Submitted: auto-replied and the X-Axle-Agent-* loop headers. Returns the Mailgun message id. " +
        "WHEN to use: Answering a message a human sent to the tenant's agents@ address; pass the inbound Message-Id as inReplyTo, the inbound References as references and the inbound subject as subject. " +
        "WHEN NOT: Not for starting threads (mail_send), not for bulk or marketing. Refused when MAIL_SEND_ENABLED is false, when a recipient is another agent address, a noreply/bounce address or off the allowed domains (env list, narrowed by this tenant's allowedRecipientDomains when that list is non-empty), or when the daily quota is spent. The from address is fixed by the platform; you cannot choose it.",
      inputSchema: {
        to: z.string().describe("The original sender's email address (one address)"),
        subject: z
          .string()
          .describe("The inbound subject; 'Re: ' is prefixed unless already present"),
        text: z.string().describe('Plain text reply body'),
        inReplyTo: z
          .string()
          .describe('The inbound Message-Id (with or without angle brackets); required'),
        references: z
          .array(z.string())
          .optional()
          .describe('The inbound References header ids, oldest first; inReplyTo is appended'),
        cc: z
          .array(z.string())
          .optional()
          .describe('Optional CC recipients (count toward MAIL_MAX_RECIPIENTS)'),
        html: z.string().optional().describe('Optional HTML alternative body'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        return await doSend('mail_send_reply', 'reply', {
          to: a.to,
          cc: a.cc,
          subject: a.subject,
          text: a.text,
          html: a.html,
          inReplyTo: a.inReplyTo,
          references: a.references,
        });
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'mail_send',
    {
      description:
        "WHAT: Send a NEW email (no thread) from this tenant's agent address via Mailgun with Auto-Submitted: auto-generated and the X-Axle-Agent-* loop headers. Returns the Mailgun message id. " +
        'WHEN to use: A persona must proactively contact a human (not answering an inbound message) and the operator has enabled new messages for the platform. ' +
        "WHEN NOT: Use mail_send_reply for answers to inbound mail. Refused (fail closed) when MAIL_NEW_MESSAGE_ENABLED is false or MAIL_SEND_ENABLED is false, for agent/noreply/bounce recipients, recipients off the allowed domains (env list, narrowed by this tenant's allowedRecipientDomains when that list is non-empty), over the recipient cap or when the daily quota is spent. Not for bulk or marketing.",
      inputSchema: {
        to: z
          .array(z.string())
          .describe('Recipient email addresses (non-empty; to+cc capped by MAIL_MAX_RECIPIENTS)'),
        subject: z.string().describe('Message subject'),
        text: z.string().describe('Plain text body'),
        cc: z.array(z.string()).optional().describe('Optional CC recipients'),
        html: z.string().optional().describe('Optional HTML alternative body'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        return await doSend('mail_send', 'new', {
          to: a.to,
          cc: a.cc,
          subject: a.subject,
          text: a.text,
          html: a.html,
        });
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  return mcp;
}

export interface CreateAppOptions {
  /** Injected fetch for tests (no network). */
  fetchImpl?: FetchLike;
  audit?: (line: string) => void;
}

export function createApp(env: NodeJS.ProcessEnv = process.env, opts: CreateAppOptions = {}) {
  const policy = loadMailPolicy(env);
  const quotas = new DailyQuotaTracker();
  const credsDir = env.MCP_TENANT_CREDS_DIR ?? '';
  const source = credsDir ? new DirCredSource(credsDir) : new EnvCredSource(env);
  const resolver = new TenantResolver(source, {
    domainSuffix: policy.domainSuffix,
    localpart: policy.localpart,
    fromNameDefault: policy.fromNameDefault,
    domainOverride: policy.domainOverride,
  });
  const tenantPolicies = tenantPolicySourceFromEnv(env);
  const mailgun = createMailgunFromEnv(env, policy.apiBase, opts.fetchImpl);
  if (!mailgun) {
    console.error(
      JSON.stringify({
        type: 'mcp.config',
        server: 'mail',
        level: 'error',
        msg: 'MAILGUN_API_KEY / MAILGUN_API_KEY_FILE not set: mail is not configured on the platform; every send tool answers isError until the key is mounted',
      }),
    );
  }
  const pubKey = env.AXLE_TENANT_PUBLIC_KEY_FILE
    ? readFileSync(env.AXLE_TENANT_PUBLIC_KEY_FILE, 'utf8')
    : (env.AXLE_TENANT_PUBLIC_KEY ?? null);
  const tenantHeader = new TenantHeader({ publicKeyPem: pubKey || null });
  const deps: ServerDeps = {
    resolver,
    policy,
    quotas,
    mailgun,
    audit: opts.audit,
    tenantPolicies,
  };

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2mb' }));

  app.get('/healthz', (_req, res) =>
    res.status(200).json({
      ok: true,
      service: 'mcp-mail',
      version: VERSION,
      mailgunConfigured: mailgun !== null,
      domainSuffix: policy.domainSuffix,
      domainOverride: policy.domainOverride || null,
      sendEnabled: policy.sendEnabled,
      newMessageEnabled: policy.newMessageEnabled,
      verifyingGatewaySignature: tenantHeader.verifying,
    }),
  );

  app.post('/mcp', async (req: Request, res: Response) => {
    const slug = tenantHeader.resolve(req.headers);
    if (!slug) {
      res.status(401).json({
        jsonrpc: '2.0',
        error: {
          code: -32001,
          message: 'Unauthorized: no valid tenant identity from the governed gateway',
        },
        id: null,
      });
      return;
    }
    try {
      const server = buildMcpServer(slug, deps);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        transport.close();
        server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    } catch (e: any) {
      console.error(
        JSON.stringify({
          type: 'mcp.error',
          server: 'mail',
          tenant: slug,
          msg: String(redactSecrets(String(e?.message ?? e))).slice(0, 300),
        }),
      );
      if (!res.headersSent)
        res
          .status(500)
          .json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  });
  const notAllowed = (_req: Request, res: Response) =>
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed (stateless server)' },
      id: null,
    });
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);
  return { app, resolver, policy, tenantHeader, mailgun, quotas, tenantPolicies };
}

if (process.argv[1] && /server\.js$/.test(process.argv[1])) {
  const PORT = parseInt(process.env.PORT ?? '8080', 10);
  const { app, policy, tenantHeader, mailgun } = createApp();
  app.listen(PORT, () => {
    console.log(
      JSON.stringify({
        type: 'mcp.start',
        server: 'mail',
        version: VERSION,
        port: PORT,
        mailgunConfigured: mailgun !== null,
        domainSuffix: policy.domainSuffix,
        domainOverride: policy.domainOverride || null,
        sendEnabled: policy.sendEnabled,
        newMessageEnabled: policy.newMessageEnabled,
        verifyingGatewaySignature: tenantHeader.verifying,
      }),
    );
  });
}
