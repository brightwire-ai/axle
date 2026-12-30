/**
 * mcp-github: Axle MCP server package for governed GitHub repository access.
 *
 * Runs hub-side in the platform namespace behind the governed gateway, which is
 * the only pod allowed to reach it. The gateway authenticates the caller,
 * enforces tool policy, risk tiers, and `repo-in-spoke-allowlist` guards, and
 * forwards signed `X-Axle-Tenant` / `X-Axle-Persona` headers. This server never
 * mounts or reads the fleet GitHub App private key; Axle-managed repositories
 * delegate to the hub Control API with a scoped internal bearer token, and
 * optional customer-owned GitHub orgs route directly to https://api.github.com
 * using per-tenant `int--github--<slug>--*` credentials when explicitly opted in.
 *
 * Tools and tiers: tools.yaml (package contract, PRD 14).
 * Kill switches (default off, fail closed):
 *   - MCP_GITHUB_WRITES_ENABLED=true          enables write-tier tools
 *   - MCP_GITHUB_DESTRUCTIVE_ENABLED=true     enables destructive-tier tools (requires writes enabled)
 *   - MCP_GITHUB_CUSTOMER_ORGS_ENABLED=true   enables per-tenant customer-owned GitHub org routing
 *
 * Endpoints:
 *   GET  /healthz   -> 200 (no tenant)
 *   POST /mcp       -> Streamable HTTP MCP (X-Axle-Tenant required)
 *   GET  /mcp       -> 405 Method Not Allowed (stateless server)
 *   DELETE /mcp     -> 405 Method Not Allowed (stateless server)
 */

import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, { type Request, type Response } from 'express';
import { z } from 'zod';
import { publishCompatToolSchemas } from './compat-json-schema.js';
import {
  type CallerContext,
  ControlApiClient,
  ControlApiConfigError,
  ControlApiHttpError,
  ControlApiValidationError,
  loadControlApiOptions,
  redactSecrets,
  scrubText,
} from './control-api.js';
import { CustomerGithubClient } from './customer-github.js';
import { GithubBackendRouter } from './router.js';
import { type ResolvedIdentity, TenantHeader } from './tenant-header.js';
import {
  NoTenantPolicySource,
  type TenantPolicySource,
  tenantPolicySourceFromEnv,
} from './tenant-policy.js';
import { credSourceFromEnv, EnvCredSource, TenantCredsResolver } from './tenants.js';

export const VERSION = '0.1.0';

export const TOOL_NAMES = [
  'github_status',
  'github_list_repos',
  'github_get_tree',
  'github_get_file',
  'github_search_code',
  'github_list_issues',
  'github_get_issue',
  'github_list_comments',
  'github_get_comment',
  'github_list_pulls',
  'github_get_pull',
  'github_get_pull_diff',
  'github_issue_status',
  'github_file_issue',
  'github_create_comment',
  'github_update_comment',
  'github_manage_labels',
  'github_pull_draft_ready',
  'github_pull_review',
  'github_delete_comment',
  'github_pull_merge',
  'github_close_issue',
  'github_close_pull',
] as const;

export interface GithubServerPolicy {
  writesEnabled: boolean;
  destructiveEnabled: boolean;
  customerOrgsEnabled?: boolean;
}

export function loadGithubServerPolicy(env: NodeJS.ProcessEnv = process.env): GithubServerPolicy {
  return {
    writesEnabled: env.MCP_GITHUB_WRITES_ENABLED === 'true',
    destructiveEnabled: env.MCP_GITHUB_DESTRUCTIVE_ENABLED === 'true',
    customerOrgsEnabled: env.MCP_GITHUB_CUSTOMER_ORGS_ENABLED === 'true',
  };
}

export interface BuildServerDeps {
  client: ControlApiClient;
  policy: GithubServerPolicy;
  router?: GithubBackendRouter;
  customerGithub?: CustomerGithubClient;
  tenantCreds?: TenantCredsResolver;
  tenantPolicy?: TenantPolicySource;
  verifyingGatewaySignature?: boolean;
  logAudit?: (entry: Record<string, unknown>) => void;
}

function ok(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function err(text: string) {
  return { content: [{ type: 'text' as const, text }], isError: true };
}

function okJson(value: unknown) {
  return ok(JSON.stringify(redactSecrets(value), null, 2));
}

function safeErr(e: unknown): string {
  if (
    e instanceof ControlApiConfigError ||
    e instanceof ControlApiValidationError ||
    e instanceof ControlApiHttpError
  ) {
    return e.message;
  }
  const msg = e instanceof Error ? e.message : String(e);
  return scrubText(msg, 600);
}

const REPO_ARG = z
  .string()
  .min(3)
  .describe("Repository in 'owner/name' format (e.g. 'example-org/example-repo')");

const NUMBER_ARG = z.number().int().positive().describe('Issue or pull request number');

const COMMENT_ID_ARG = z
  .union([z.number().int().positive(), z.string().regex(/^\d+$/)])
  .describe('GitHub comment numeric ID');

const PAGE_ARG = z.number().int().min(1).optional().describe('Page number (1-indexed)');
const PER_PAGE_ARG = z
  .number()
  .int()
  .min(1)
  .max(100)
  .optional()
  .describe('Results per page (1-100)');

export function buildMcpServer(identity: ResolvedIdentity, deps: BuildServerDeps): McpServer {
  const mcp = new McpServer({ name: 'mcp-github', version: VERSION });
  publishCompatToolSchemas(mcp);
  const ctx: CallerContext = {
    slug: identity.slug,
    persona: identity.persona,
    requestId: identity.requestId,
    actorKind: identity.actorKind,
    humanSubject: identity.human?.subject ?? null,
    humanEmail: identity.human?.email ?? null,
    turnId: identity.human?.turnId ?? null,
  };
  const router =
    deps.router ??
    new GithubBackendRouter({
      controlApi: deps.client,
      customerGithub: deps.customerGithub ?? new CustomerGithubClient(),
      tenantCreds: deps.tenantCreds ?? new TenantCredsResolver(new EnvCredSource({})),
      tenantPolicy: deps.tenantPolicy ?? new NoTenantPolicySource(),
      policy: deps.policy,
    });
  const logAudit =
    deps.logAudit ??
    ((entry: Record<string, unknown>) => {
      console.log(JSON.stringify(entry));
    });

  const auditMutation = (tool: string, repo: string, detail: Record<string, unknown> = {}) => {
    logAudit({
      type: 'mcp.mutation',
      server: 'github',
      tenant: identity.slug,
      persona: identity.persona ?? undefined,
      actorKind: identity.actorKind,
      human: identity.human?.email ?? undefined,
      humanSubject: identity.human?.subject ?? undefined,
      humanEmail: identity.human?.email ?? undefined,
      turnId: identity.human?.turnId ?? undefined,
      requestId: identity.requestId ?? undefined,
      tool,
      repo,
      ...detail,
    });
  };

  // --- Read tools (13) ---

  mcp.registerTool(
    'github_status',
    {
      description:
        "WHAT: Report this tenant's mcp-github server wiring: tenant slug, persona, backend mode (hub or spoke), Control API and customer-org credential/policy status, write/destructive kill switches, and gateway signature verification status. Never returns secrets. " +
        'WHEN to use: Smoke/canary check or diagnosing why GitHub tools are unavailable. ' +
        'WHEN NOT: Makes no Control API or GitHub call; use github_list_repos to see authorized repositories.',
      inputSchema: {},
    },
    async () => okJson(router.status(identity, VERSION, deps.verifyingGatewaySignature ?? false)),
  );

  mcp.registerTool(
    'github_list_repos',
    {
      description:
        'WHAT: List the GitHub repositories this tenant is authorized to access (Axle-managed via Control API and, when enabled, customer-owned org repositories), along with each repository backend/access scope. ' +
        'WHEN to use: Discover allowed owner/name values before reading files, issues, or pull requests. ' +
        'WHEN NOT: Does not list repository contents; use github_get_tree once you have a repository.',
      inputSchema: {},
    },
    async () => {
      try {
        return okJson(await router.listRepos(ctx));
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  mcp.registerTool(
    'github_get_tree',
    {
      description:
        'WHAT: List directory entries in an authorized GitHub repository at an optional path and git ref. ' +
        'WHEN to use: Explore repository layout before reading a file with github_get_file. ' +
        'WHEN NOT: Do not use to read file contents (use github_get_file).',
      inputSchema: {
        repo: REPO_ARG,
        path: z
          .string()
          .optional()
          .describe('Directory path within the repository (empty for root)'),
        ref: z.string().optional().describe('Optional branch, tag, or commit SHA'),
      },
    },
    async (args) => {
      try {
        const { data } = await router.getTree(ctx, args);
        return okJson(data);
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  mcp.registerTool(
    'github_get_file',
    {
      description:
        'WHAT: Read one text file from an authorized GitHub repository at an optional git ref (size-capped and secret-redacted). ' +
        'WHEN to use: Inspect source code, docs, configs, or workflow files. ' +
        'WHEN NOT: Do not use for directories (use github_get_tree) or binary artifacts.',
      inputSchema: {
        repo: REPO_ARG,
        path: z.string().min(1).describe('File path within the repository'),
        ref: z.string().optional().describe('Optional branch, tag, or commit SHA'),
      },
    },
    async (args) => {
      try {
        const { data } = await router.getFile(ctx, args);
        return okJson(data);
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  mcp.registerTool(
    'github_search_code',
    {
      description:
        'WHAT: Search code inside one authorized GitHub repository. ' +
        'WHEN to use: Locate symbols, config keys, or file paths before calling github_get_file. ' +
        'WHEN NOT: Do not use to search issues (use github_list_issues).',
      inputSchema: {
        repo: REPO_ARG,
        q: z.string().min(1).describe('Code search query terms'),
        page: PAGE_ARG,
        per_page: PER_PAGE_ARG,
      },
    },
    async (args) => {
      try {
        const { data } = await router.searchCode(ctx, args);
        return okJson(data);
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  mcp.registerTool(
    'github_list_issues',
    {
      description:
        'WHAT: List issues in an authorized GitHub repository (platform repo stays open-only for spokes; other granted repos support open/closed/all). ' +
        'WHEN to use: Search existing issues before filing a duplicate or find issue numbers for follow-up. ' +
        'WHEN NOT: Use github_get_issue for full body/metadata of one issue, or github_list_pulls for pull requests.',
      inputSchema: {
        repo: REPO_ARG,
        state: z.enum(['open', 'closed', 'all']).optional().describe('Issue state filter'),
        page: PAGE_ARG,
        per_page: PER_PAGE_ARG,
        from: z.string().optional().describe('Optional hub filter for from:<caller> label'),
        affects: z.string().optional().describe('Optional hub filter for affects:<caller> label'),
      },
    },
    async (args) => {
      try {
        const { data } = await router.listIssues(ctx, args);
        return okJson(data);
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  mcp.registerTool(
    'github_get_issue',
    {
      description:
        'WHAT: Fetch one GitHub issue by number in an authorized repository (title, body, labels, state, URL). ' +
        'WHEN to use: Inspect an issue before commenting, relabeling, or referencing it. ' +
        'WHEN NOT: Use github_list_comments to read comments on the issue.',
      inputSchema: {
        repo: REPO_ARG,
        number: NUMBER_ARG,
      },
    },
    async (args) => {
      try {
        const { data } = await router.getIssue(ctx, args);
        return okJson(data);
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  mcp.registerTool(
    'github_list_comments',
    {
      description:
        'WHAT: List comments on an issue or pull request in an authorized GitHub repository. ' +
        'WHEN to use: Read discussion history and find comment IDs before replying or updating your own comment. ' +
        'WHEN NOT: Use github_get_comment if you already have a single comment ID.',
      inputSchema: {
        repo: REPO_ARG,
        number: NUMBER_ARG,
        page: PAGE_ARG,
        per_page: PER_PAGE_ARG,
      },
    },
    async (args) => {
      try {
        const { data } = await router.listComments(ctx, args);
        return okJson(data);
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  mcp.registerTool(
    'github_get_comment',
    {
      description:
        'WHAT: Fetch one GitHub comment by numeric ID in an authorized repository. ' +
        'WHEN to use: Verify a specific comment before editing or deleting it. ' +
        'WHEN NOT: Use github_list_comments to read an entire thread.',
      inputSchema: {
        repo: REPO_ARG,
        id: COMMENT_ID_ARG,
      },
    },
    async (args) => {
      try {
        const { data } = await router.getComment(ctx, args);
        return okJson(data);
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  mcp.registerTool(
    'github_list_pulls',
    {
      description:
        'WHAT: List pull requests in an authorized GitHub repository with optional state, head/base branch, and sort filters. ' +
        'WHEN to use: Verify whether a PR exists for a branch or inspect open PRs before review. ' +
        'WHEN NOT: Use github_get_pull for full metadata/checks or github_get_pull_diff for the patch.',
      inputSchema: {
        repo: REPO_ARG,
        state: z.enum(['open', 'closed', 'all']).optional().describe('Pull request state filter'),
        page: PAGE_ARG,
        per_page: PER_PAGE_ARG,
        head: z.string().optional().describe('Filter by head branch (owner:branch or branch)'),
        base: z.string().optional().describe('Filter by base branch'),
        sort: z
          .enum(['created', 'updated', 'popularity', 'long-running'])
          .optional()
          .describe('Sort field'),
        direction: z.enum(['asc', 'desc']).optional().describe('Sort direction'),
      },
    },
    async (args) => {
      try {
        const { data } = await router.listPulls(ctx, args);
        return okJson(data);
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  mcp.registerTool(
    'github_get_pull',
    {
      description:
        'WHAT: Fetch pull request metadata (title, body, state, draft, head SHA, head/base branch, checks/reviews) in an authorized repository. ' +
        'WHEN to use: Verify PR state, head SHA, and mergeability before posting a link, reviewing, or merging. ' +
        'WHEN NOT: Use github_get_pull_diff to inspect file diffs.',
      inputSchema: {
        repo: REPO_ARG,
        number: NUMBER_ARG,
      },
    },
    async (args) => {
      try {
        const { data } = await router.getPull(ctx, args);
        return okJson(data);
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  mcp.registerTool(
    'github_get_pull_diff',
    {
      description:
        'WHAT: Fetch the complete paginated, secret-redacted unified diff of a pull request in an authorized repository (optional page/offset/limit and head_sha guard). ' +
        'WHEN to use: Perform code review or verify what a PR actually changes. ' +
        'WHEN NOT: Use github_get_pull for metadata/SHA/checks.',
      inputSchema: {
        repo: REPO_ARG,
        number: NUMBER_ARG,
        page: PAGE_ARG,
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            'UTF-8 byte offset into the redacted unified diff (0-indexed); pass the nextOffset of the previous page',
          ),
        limit: z
          .number()
          .int()
          .min(1024)
          .max(200 * 1024)
          .optional()
          .describe('Page size in bytes (1024-204800; default 204800)'),
        head_sha: z
          .string()
          .regex(/^[0-9a-fA-F]{40}$/)
          .optional()
          .describe(
            'Optional 40-hex commit SHA to guard against stale head reads (409 on mismatch)',
          ),
      },
    },
    async (args) => {
      try {
        const { data } = await router.getPullDiff(ctx, args);
        return okJson(data);
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  mcp.registerTool(
    'github_issue_status',
    {
      description:
        'WHAT: List GitHub issues filed by this tenant along with their linked hub support request status. ' +
        'WHEN to use: Check issues this tenant already filed before opening a new one. ' +
        'WHEN NOT: Use github_get_issue to read a specific issue number.',
      inputSchema: {},
    },
    async () => {
      try {
        return okJson(await router.issueStatus(ctx));
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  // --- Write tools (6) ---

  mcp.registerTool(
    'github_file_issue',
    {
      description:
        'WHAT: File a new GitHub issue in an authorized repository (Axle-managed via Control API or customer-owned org). ' +
        'WHEN to use: Report a reproducible bug, defect, or tracked task after checking github_list_issues / github_issue_status for duplicates. ' +
        'WHEN NOT: Do not file duplicates; add a comment with github_create_comment instead.',
      inputSchema: {
        repo: REPO_ARG,
        title: z.string().min(1).describe('Issue title'),
        body: z.string().min(1).describe('Issue body (markdown, no secrets)'),
        labels: z.array(z.string().min(1)).optional().describe('Optional issue labels (hub only)'),
        affects: z.string().optional().describe('Optional affected caller slug (hub only)'),
        request_id: z.string().optional().describe('Optional linked hub request ID (hub only)'),
      },
    },
    async (args) => {
      try {
        const { backend, data } = await router.fileIssue(ctx, args);
        auditMutation('github_file_issue', args.repo, { backend });
        return okJson(data);
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  mcp.registerTool(
    'github_create_comment',
    {
      description:
        'WHAT: Post a comment on an issue or pull request in an authorized GitHub repository. ' +
        'WHEN to use: Add status updates, review evidence, or follow-up details on an existing issue or PR. ' +
        'WHEN NOT: Never post secrets or unverified links; to fix a typo in your own comment use github_update_comment.',
      inputSchema: {
        repo: REPO_ARG,
        number: NUMBER_ARG,
        body: z.string().min(1).describe('Comment body (markdown, no secrets)'),
      },
    },
    async (args) => {
      try {
        const { backend, data } = await router.createComment(ctx, args);
        auditMutation('github_create_comment', args.repo, { backend, number: args.number });
        return okJson(data);
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  mcp.registerTool(
    'github_update_comment',
    {
      description:
        'WHAT: Edit an existing comment (spokes may edit only comments they created) in an authorized GitHub repository. ' +
        'WHEN to use: Correct or update an existing comment in place instead of posting duplicate noise. ' +
        'WHEN NOT: Do not attempt to edit another tenant or human comment.',
      inputSchema: {
        repo: REPO_ARG,
        id: COMMENT_ID_ARG,
        body: z.string().min(1).describe('Replacement comment body (markdown, no secrets)'),
      },
    },
    async (args) => {
      try {
        const { backend, data } = await router.updateComment(ctx, args);
        auditMutation('github_update_comment', args.repo, {
          backend,
          commentId: String(args.id),
        });
        return okJson(data);
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  mcp.registerTool(
    'github_manage_labels',
    {
      description:
        'WHAT: Add or remove existing labels on an issue or pull request in an authorized GitHub repository. ' +
        'WHEN to use: Triage or update coordination labels when your policy grants label writes. ' +
        'WHEN NOT: Cannot modify reserved attribution labels (from:* / affects:*).',
      inputSchema: {
        repo: REPO_ARG,
        number: NUMBER_ARG,
        add: z.array(z.string().min(1)).optional().describe('Labels to add'),
        remove: z.array(z.string().min(1)).optional().describe('Labels to remove'),
      },
    },
    async (args) => {
      try {
        const { backend, data } = await router.manageLabels(ctx, args);
        auditMutation('github_manage_labels', args.repo, {
          backend,
          number: args.number,
          addCount: args.add?.length ?? 0,
          removeCount: args.remove?.length ?? 0,
        });
        return okJson(data);
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  mcp.registerTool(
    'github_pull_draft_ready',
    {
      description:
        'WHAT: Toggle a pull request between draft (`draft: true`) and ready for review (`draft: false`) in an authorized repository. ' +
        'WHEN to use: Mark a reviewed PR ready or return a PR with failing checks to draft (when explicitly granted). ' +
        'WHEN NOT: Does not merge or edit code; code edits stay in coding runners.',
      inputSchema: {
        repo: REPO_ARG,
        number: NUMBER_ARG,
        draft: z.boolean().describe('true to convert to draft; false to mark ready for review'),
      },
    },
    async (args) => {
      try {
        const { backend, data } = await router.pullDraftReady(ctx, args);
        auditMutation('github_pull_draft_ready', args.repo, {
          backend,
          number: args.number,
          draft: args.draft,
        });
        return okJson(data);
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  mcp.registerTool(
    'github_pull_review',
    {
      description:
        'WHAT: Submit a pull request review (COMMENT, APPROVE, or REQUEST_CHANGES) in an authorized GitHub repository. ' +
        'WHEN to use: Record an independent review verdict after reading github_get_pull and github_get_pull_diff (when granted by policy). ' +
        'WHEN NOT: Never approve your own work; fleet App reviews do not bypass human merge gates.',
      inputSchema: {
        repo: REPO_ARG,
        number: NUMBER_ARG,
        event: z
          .enum(['COMMENT', 'APPROVE', 'REQUEST_CHANGES'])
          .describe('GitHub review event type'),
        body: z
          .string()
          .optional()
          .describe('Review summary text (required for COMMENT and REQUEST_CHANGES)'),
      },
    },
    async (args) => {
      try {
        const { backend, data } = await router.pullReview(ctx, args);
        auditMutation('github_pull_review', args.repo, {
          backend,
          number: args.number,
          event: args.event,
        });
        return okJson(data);
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  // --- Destructive tools (4) ---

  mcp.registerTool(
    'github_delete_comment',
    {
      description:
        'WHAT: Permanently delete a comment (spokes may delete only comments they created) in an authorized GitHub repository. ' +
        'WHEN to use: Remove an erroneous or accidental comment you posted when editing in place is not appropriate. ' +
        'WHEN NOT: Prefer github_update_comment to preserve audit trail unless deletion is required.',
      inputSchema: {
        repo: REPO_ARG,
        id: COMMENT_ID_ARG,
      },
    },
    async (args) => {
      try {
        const { backend, data } = await router.deleteComment(ctx, args);
        auditMutation('github_delete_comment', args.repo, {
          backend,
          commentId: String(args.id),
        });
        return okJson(data);
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  mcp.registerTool(
    'github_pull_merge',
    {
      description:
        'WHAT: Merge an approved, green pull request (on hub via Control API merge gates, or on customer-owned repos only when MCP_GITHUB_DESTRUCTIVE_ENABLED=true and tenantPolicy.<slug>.allowPullMerge=true). ' +
        'WHEN to use: Merging a pull request after verifying head SHA, checks, and merge class via github_get_pull. ' +
        'WHEN NOT: Hard-refused on Axle spoke repos and default-refused on customer repos without explicit allowPullMerge.',
      inputSchema: {
        repo: REPO_ARG,
        number: NUMBER_ARG,
        sha: z
          .string()
          .optional()
          .describe('Optional expected 40-char head commit SHA to guard against races'),
      },
    },
    async (args) => {
      try {
        const { backend, data } = await router.pullMerge(ctx, args);
        auditMutation('github_pull_merge', args.repo, { backend, number: args.number });
        return okJson(data);
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  mcp.registerTool(
    'github_close_issue',
    {
      description:
        'WHAT: Close (or reopen with state="open") an issue in an authorized GitHub repository when granted by policy. ' +
        'WHEN to use: Close a resolved or duplicate issue after recording the outcome in a comment. ' +
        'WHEN NOT: Default-denied for spokes unless explicitly granted in spokePolicies.',
      inputSchema: {
        repo: REPO_ARG,
        number: NUMBER_ARG,
        state: z.enum(['closed', 'open']).optional().describe('Target state (default: closed)'),
      },
    },
    async (args) => {
      try {
        const { backend, data } = await router.closeIssue(ctx, args);
        auditMutation('github_close_issue', args.repo, {
          backend,
          number: args.number,
          state: args.state ?? 'closed',
        });
        return okJson(data);
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  mcp.registerTool(
    'github_close_pull',
    {
      description:
        'WHAT: Close (or reopen with state="open") a pull request without merging in an authorized GitHub repository when granted by policy. ' +
        'WHEN to use: Close a superseded or abandoned pull request after explaining why in a comment. ' +
        'WHEN NOT: Does not merge (use github_pull_merge on hub); default-denied for spokes unless explicitly granted.',
      inputSchema: {
        repo: REPO_ARG,
        number: NUMBER_ARG,
        state: z.enum(['closed', 'open']).optional().describe('Target state (default: closed)'),
      },
    },
    async (args) => {
      try {
        const { backend, data } = await router.closePull(ctx, args);
        auditMutation('github_close_pull', args.repo, {
          backend,
          number: args.number,
          state: args.state ?? 'closed',
        });
        return okJson(data);
      } catch (e: unknown) {
        return err(safeErr(e));
      }
    },
  );

  return mcp;
}

export interface CreateAppOptions {
  fetchImpl?: typeof fetch;
  customerFetchImpl?: typeof fetch;
  /** Test-only override for CustomerGithubClient API base URL (never read from env). */
  customerApiBaseUrl?: string;
  logAudit?: (entry: Record<string, unknown>) => void;
  now?: () => number;
}

export function createApp(env: NodeJS.ProcessEnv = process.env, opts: CreateAppOptions = {}) {
  const policy = loadGithubServerPolicy(env);
  const client = new ControlApiClient({
    ...loadControlApiOptions(env),
    fetchImpl: opts.fetchImpl,
  });
  const customerGithub = new CustomerGithubClient({
    apiBaseUrl: opts.customerApiBaseUrl,
    fetchImpl: opts.customerFetchImpl ?? opts.fetchImpl,
    now: opts.now,
  });
  const tenantCreds = new TenantCredsResolver(credSourceFromEnv(env));
  const tenantPolicy = tenantPolicySourceFromEnv(env);
  const router = new GithubBackendRouter({
    controlApi: client,
    customerGithub,
    tenantCreds,
    tenantPolicy,
    policy,
    now: opts.now,
  });

  const pubKey = env.AXLE_TENANT_PUBLIC_KEY_FILE
    ? readFileSync(env.AXLE_TENANT_PUBLIC_KEY_FILE, 'utf8')
    : (env.AXLE_TENANT_PUBLIC_KEY ?? null);
  const tenantHeader = new TenantHeader({ publicKeyPem: pubKey || null, now: opts.now });

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  app.get('/healthz', (_req, res) =>
    res.status(200).json({
      ok: true,
      service: 'mcp-github',
      version: VERSION,
      configured: client.configured,
      writesEnabled: policy.writesEnabled,
      destructiveEnabled: policy.writesEnabled && policy.destructiveEnabled,
      customerOrgsEnabled: Boolean(policy.customerOrgsEnabled),
      verifyingGatewaySignature: tenantHeader.verifying,
    }),
  );

  app.post('/mcp', async (req: Request, res: Response) => {
    const identity = tenantHeader.resolve(req.headers);
    if (!identity) {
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
      const server = buildMcpServer(identity, {
        client,
        router,
        customerGithub,
        tenantCreds,
        tenantPolicy,
        policy,
        verifyingGatewaySignature: tenantHeader.verifying,
        logAudit: opts.logAudit,
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        transport.close();
        server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(
        JSON.stringify({
          type: 'mcp.error',
          server: 'github',
          tenant: identity.slug,
          persona: identity.persona ?? undefined,
          actorKind: identity.actorKind,
          humanSubject: identity.human?.subject ?? undefined,
          turnId: identity.human?.turnId ?? undefined,
          msg: scrubText(msg, 300),
        }),
      );
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal error' },
          id: null,
        });
      }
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

  return { app, client, customerGithub, router, policy, tenantHeader };
}

if (process.argv[1] && /server\.js$/.test(process.argv[1])) {
  const PORT = parseInt(process.env.PORT ?? '8080', 10);
  const { app, client, policy, tenantHeader } = createApp();
  app.listen(PORT, () => {
    console.log(
      JSON.stringify({
        type: 'mcp.start',
        server: 'github',
        version: VERSION,
        port: PORT,
        configured: client.configured,
        writesEnabled: policy.writesEnabled,
        destructiveEnabled: policy.writesEnabled && policy.destructiveEnabled,
        customerOrgsEnabled: Boolean(policy.customerOrgsEnabled),
        verifyingGatewaySignature: tenantHeader.verifying,
      }),
    );
  });
}
