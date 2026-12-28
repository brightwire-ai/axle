/**
 * Write-time canonical GitHub issue ownership guard for mcp-planka (#2575).
 *
 * Ensures direct spoke Planka card creation and Engineering `## DISPATCH` handoff
 * comments run the same canonical Control API issue-ownership coordinator under the
 * caller's verified spoke/persona/human identity before mutating Planka.
 *
 * Defaults OFF (`MCP_PLANKA_ISSUE_OWNERSHIP_ENABLED !== 'true'`). When enabled:
 * - Non-issue cards bypass without extra reads or Control API calls.
 * - Unrelated boards outside the configured board allowlist bypass cleanly.
 * - Issue-backed cards on guarded boards fail closed (refuse write, return explicit
 *   hold or existing owner) whenever conflicted, denied, or unreachable.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PlankaHumanInput } from './server.js';

export const DEFAULT_CONTROL_API_URL = 'http://control-api.platform.svc.cluster.local:8080';
export const DEFAULT_CONTROL_API_TIMEOUT_MS = 15_000;

const ISSUE_SHORT_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9][0-9]{0,9})$/;
const ISSUE_URL_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/([1-9][0-9]{0,9})\/?$/;
const ISSUE_IN_TEXT_RE =
  /(?:https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/([1-9][0-9]{0,9})|([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9][0-9]{0,9}))/;
const ISSUE_NUMBER_ONLY_RE = /(?:^|[\s([#:])#([1-9][0-9]{0,9})\b/;
const BARE_NUMBER_RE = /^#?([1-9][0-9]{0,9})$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const METADATA_ISSUE_LINE_RE =
  /^(?:canonical[-_ ]?issue|source[-_ ]?issue|github[-_ ]?issue|issue[-_ ]?url|issue|source)\s*:\s*(.+)$/gim;
const SCOPE_REPO_RE = /^\s*repo\s*:\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\s*$/im;
const STATE_FENCE_RE = /^([`~]{3,})([A-Za-z0-9_-]*)[^\n]*\n([\s\S]*?)^\1[ \t]*$/gm;
const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;

export interface CanonicalIssueRef {
  repo: string;
  number: number;
  key: string;
  url: string;
}

export interface OwnershipCallerContext {
  slug: string;
  persona: string | null;
  actorKind: 'human' | 'autonomous';
  directHuman: boolean;
  human: PlankaHumanInput | null;
  requestId: string | null;
}

export interface ReserveResponse {
  slug: string;
  canonicalIssue: string;
  generation?: number;
  reservationId?: string;
  owner?: string;
  cardId?: string | null;
  existingCardId?: string | null;
  reconciled?: boolean;
  bypassed?: boolean;
}

export interface HandoffResponse {
  ok: boolean;
  bypassed?: boolean;
  owner?: string;
  cardId?: string;
  handoffTarget?: string | null;
}

export class IssueOwnershipGuardError extends Error {
  readonly status: number;
  readonly code: string;
  readonly hold: boolean;
  readonly canonicalIssue: string | null;
  readonly existingOwner: string | null;
  readonly existingCardId: string | null;
  readonly existingPrUrl: string | null;

  constructor(opts: {
    status: number;
    message: string;
    code?: string;
    hold?: boolean;
    canonicalIssue?: string | null;
    existingOwner?: string | null;
    existingCardId?: string | null;
    existingPrUrl?: string | null;
  }) {
    super(opts.message);
    this.name = 'IssueOwnershipGuardError';
    this.status = opts.status;
    this.code = opts.code ?? 'issue_ownership_hold';
    this.hold = opts.hold ?? true;
    this.canonicalIssue = opts.canonicalIssue ?? null;
    this.existingOwner = opts.existingOwner ?? null;
    this.existingCardId = opts.existingCardId ?? null;
    this.existingPrUrl = opts.existingPrUrl ?? null;
  }

  formatRefusal(): string {
    const parts = [this.message];
    if (this.existingOwner) parts.push(`existingOwner=${this.existingOwner}`);
    if (this.existingCardId) parts.push(`existingCardId=${this.existingCardId}`);
    if (this.existingPrUrl) parts.push(`existingPrUrl=${this.existingPrUrl}`);
    parts.push(`code=${this.code}`);
    parts.push('hold=true');
    return `Refused by issue ownership guard: ${parts.join(' | ')}. No data was modified.`;
  }
}

function scrubSecret(text: string, secret?: string | null): string {
  let out = text.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]');
  if (secret && secret.length >= 8) {
    out = out.split(secret).join('[REDACTED]');
  }
  return out.slice(0, 400);
}

/** Remove `## BRIEF` prose sections outside fenced code blocks so brief text cannot spoof issue refs. */
export function stripUntrustedBriefText(raw: string): string {
  const lines = String(raw || '')
    .replace(/\r\n/g, '\n')
    .split('\n');
  const kept: string[] = [];
  let inBrief = false;
  let fenceChar: string | null = null;
  for (const line of lines) {
    const fm = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fm?.[1]) {
      const ch = fm[1][0] ?? null;
      if (!fenceChar) fenceChar = ch;
      else if (fenceChar === ch) fenceChar = null;
    }
    if (!fenceChar) {
      const m = /^##\s+([A-Za-z][A-Za-z0-9_-]*)\s*$/.exec(line.trim());
      if (m?.[1]) {
        inBrief = m[1].toUpperCase() === 'BRIEF';
        if (inBrief) continue;
      }
    }
    if (!inBrief) kept.push(line);
  }
  return kept.join('\n');
}

function parseIssueRef(raw: unknown, defaultRepo?: string | null): CanonicalIssueRef | null {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0 && defaultRepo) {
    if (REPO_RE.test(defaultRepo)) {
      return {
        repo: defaultRepo,
        number: raw,
        key: `${defaultRepo}#${raw}`,
        url: `https://github.com/${defaultRepo}/issues/${raw}`,
      };
    }
    return null;
  }
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  const mShort = ISSUE_SHORT_RE.exec(s);
  if (mShort?.[1] && mShort[2]) {
    const number = Number(mShort[2]);
    return {
      repo: mShort[1],
      number,
      key: `${mShort[1]}#${number}`,
      url: `https://github.com/${mShort[1]}/issues/${number}`,
    };
  }
  const mUrl = ISSUE_URL_RE.exec(s);
  if (mUrl?.[1] && mUrl[2]) {
    const number = Number(mUrl[2]);
    return {
      repo: mUrl[1],
      number,
      key: `${mUrl[1]}#${number}`,
      url: `https://github.com/${mUrl[1]}/issues/${number}`,
    };
  }
  const inline = ISSUE_IN_TEXT_RE.exec(s);
  if (inline) {
    const repo = inline[1] || inline[3];
    const numStr = inline[2] || inline[4];
    if (repo && numStr) {
      const number = Number(numStr);
      return {
        repo,
        number,
        key: `${repo}#${number}`,
        url: `https://github.com/${repo}/issues/${number}`,
      };
    }
  }
  if (defaultRepo && REPO_RE.test(defaultRepo)) {
    const bare = BARE_NUMBER_RE.exec(s);
    if (bare?.[1]) {
      const number = Number(bare[1]);
      return {
        repo: defaultRepo,
        number,
        key: `${defaultRepo}#${number}`,
        url: `https://github.com/${defaultRepo}/issues/${number}`,
      };
    }
    const numInText = ISSUE_NUMBER_ONLY_RE.exec(s);
    if (numInText?.[1]) {
      const number = Number(numInText[1]);
      return {
        repo: defaultRepo,
        number,
        key: `${defaultRepo}#${number}`,
        url: `https://github.com/${defaultRepo}/issues/${number}`,
      };
    }
  }
  return null;
}

function parseFlatYaml(body: string): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  for (const raw of String(body || '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line);
    if (!m?.[1]) continue;
    let value = (m[2] ?? '').trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (value === '' || value === 'null' || value === '~') out[m[1]] = null;
    else if (value === 'true') out[m[1]] = true;
    else if (value === 'false') out[m[1]] = false;
    else if (/^[1-9][0-9]{0,9}$/.test(value)) out[m[1]] = Number(value);
    else out[m[1]] = value;
  }
  return Object.keys(out).length ? out : null;
}

function parseStateBlock(descWithoutBrief: string): Record<string, unknown> | null {
  const text = String(descWithoutBrief || '').replace(/\r\n/g, '\n');
  const stateAt = text.search(/^##\s+STATE\s*$/im);
  if (stateAt < 0) return null;
  const rest = text.slice(stateAt);
  const nextHeading = rest.slice(1).search(/^##\s+/m);
  const region = nextHeading >= 0 ? rest.slice(0, nextHeading + 1) : rest;
  STATE_FENCE_RE.lastIndex = 0;
  const m = STATE_FENCE_RE.exec(region);
  if (!m?.[3]) return null;
  const lang = (m[2] || '').toLowerCase();
  const body = m[3].trim();
  if (!body) return null;
  if (lang === 'json' || body.startsWith('{')) {
    try {
      const parsed = JSON.parse(body);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      if (lang === 'json' || body.startsWith('{')) return null;
    }
  }
  if (lang === 'yaml' || lang === 'yml' || lang === '') {
    return parseFlatYaml(body);
  }
  return null;
}

/**
 * Extract canonical GitHub issue reference ONLY from structured card metadata (`## STATE` JSON/YAML,
 * explicit metadata lines outside `## BRIEF`, or card title), never from `## BRIEF` prose.
 * Returns null for ordinary non-issue cards.
 */
export function extractCanonicalIssue(card: {
  name?: string | null;
  description?: string | null;
}): CanonicalIssueRef | null {
  const desc = stripUntrustedBriefText(String(card?.description ?? ''));
  const state = parseStateBlock(desc);
  const stateRepo =
    typeof state?.repo === 'string' && REPO_RE.test(state.repo.trim()) ? state.repo.trim() : null;
  const scopeRepo = SCOPE_REPO_RE.exec(desc)?.[1] ?? stateRepo ?? null;
  if (state) {
    for (const field of [
      state.canonical_issue,
      state.canonicalIssue,
      state.issue_url,
      state.github_issue,
      state.source_issue,
      state.issue,
    ]) {
      const parsed = parseIssueRef(field, scopeRepo);
      if (parsed) return parsed;
    }
  }
  for (const metaLine of desc.matchAll(METADATA_ISSUE_LINE_RE)) {
    if (metaLine[1]) {
      const parsed = parseIssueRef(metaLine[1], scopeRepo);
      if (parsed) return parsed;
    }
  }
  const name = String(card?.name ?? '').trim();
  const inName = parseIssueRef(name);
  if (inName) return inName;
  if (scopeRepo) {
    const numMatch = ISSUE_NUMBER_ONLY_RE.exec(name);
    if (numMatch?.[1]) {
      const number = Number(numMatch[1]);
      return {
        repo: scopeRepo,
        number,
        key: `${scopeRepo}#${number}`,
        url: `https://github.com/${scopeRepo}/issues/${number}`,
      };
    }
  }
  return null;
}

/** True when a Planka comment is an Engineering `## DISPATCH` handoff outside fenced code blocks. */
export function isDispatchHandoffComment(text: string): boolean {
  const lines = String(text || '')
    .replace(/\r\n/g, '\n')
    .split('\n');
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && /^##\s+DISPATCH\b/i.test(line.trim())) return true;
  }
  return false;
}

export function extractDispatchTargetPersona(text: string): string {
  const cleaned = stripUntrustedBriefText(String(text || ''));
  const m = /^(?:agent|target|persona|assignee)\s*:\s*([a-z][a-z0-9-]{0,40})\s*$/im.exec(cleaned);
  if (m?.[1] && PERSONA_RE.test(m[1].toLowerCase())) {
    return m[1].toLowerCase();
  }
  return 'engineering';
}

interface TenantIssueOwnershipPolicy {
  enabled?: boolean;
  boards?: string[];
}

export interface IssueOwnershipGuardOptions {
  enabled: boolean;
  tenants: string[];
  boards: string[];
  controlApiUrl: string;
  token: string | null;
  tokenFile: string | null;
  timeoutMs: number;
  tenantPolicyDir: string | null;
  fetchImpl?: typeof fetch;
}

export class IssueOwnershipGuard {
  readonly enabled: boolean;
  private readonly tenants: ReadonlySet<string>;
  private readonly boards: ReadonlySet<string>;
  private readonly controlApiUrl: string;
  private readonly tokenValue: string | null;
  private readonly tokenFile: string | null;
  private readonly timeoutMs: number;
  private readonly tenantPolicyDir: string | null;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: IssueOwnershipGuardOptions) {
    this.enabled = opts.enabled;
    this.tenants = new Set(opts.tenants.map((s) => s.trim().toLowerCase()).filter(Boolean));
    this.boards = new Set(opts.boards.map((s) => s.trim().toLowerCase()).filter(Boolean));
    this.controlApiUrl = opts.controlApiUrl.trim().replace(/\/+$/, '');
    this.tokenValue = opts.token?.trim() || null;
    this.tokenFile = opts.tokenFile?.trim() || null;
    this.timeoutMs = opts.timeoutMs;
    this.tenantPolicyDir = opts.tenantPolicyDir?.trim() || null;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private readTenantPolicy(slug: string): TenantIssueOwnershipPolicy | null {
    if (!this.tenantPolicyDir) return null;
    const p = join(this.tenantPolicyDir, `${slug}.json`);
    if (!existsSync(p)) return null;
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf8'));
      const io = parsed?.issueOwnership;
      return io && typeof io === 'object' ? (io as TenantIssueOwnershipPolicy) : null;
    } catch {
      return null;
    }
  }

  isEnabledForTenant(slug: string): boolean {
    const norm = slug.trim().toLowerCase();
    const policy = this.readTenantPolicy(norm);
    if (policy && typeof policy.enabled === 'boolean') return policy.enabled;
    if (!this.enabled) return false;
    if (this.tenants.size > 0 && !this.tenants.has(norm)) return false;
    return true;
  }

  hasBoardFilter(slug: string): boolean {
    const policy = this.readTenantPolicy(slug.trim().toLowerCase());
    if (policy && Array.isArray(policy.boards)) return policy.boards.length > 0;
    return this.boards.size > 0;
  }

  isBoardCovered(
    slug: string,
    board: { boardId?: string | null; boardName?: string | null },
  ): boolean {
    const policy = this.readTenantPolicy(slug.trim().toLowerCase());
    const allowed =
      policy && Array.isArray(policy.boards)
        ? new Set(policy.boards.map((b) => String(b).trim().toLowerCase()).filter(Boolean))
        : this.boards;
    if (allowed.size === 0) return true;
    const id = String(board.boardId ?? '')
      .trim()
      .toLowerCase();
    const name = String(board.boardName ?? '')
      .trim()
      .toLowerCase();
    if (!id && !name) return true;
    if (id && allowed.has(id)) return true;
    if (name && allowed.has(name)) return true;
    if (!name) {
      for (const entry of allowed) {
        if (!/^\d+$/.test(entry)) return true;
      }
    }
    return false;
  }

  private readToken(): string {
    if (this.tokenFile) {
      let raw: string;
      try {
        raw = readFileSync(this.tokenFile, 'utf8').trim();
      } catch {
        throw new IssueOwnershipGuardError({
          status: 503,
          code: 'issue_ownership_unavailable',
          message:
            'Control API token file could not be read (CONTROL_API_TOKEN_FILE); failing closed',
        });
      }
      if (!raw) {
        throw new IssueOwnershipGuardError({
          status: 503,
          code: 'issue_ownership_unavailable',
          message: 'Control API token file is empty (CONTROL_API_TOKEN_FILE); failing closed',
        });
      }
      return raw;
    }
    if (this.tokenValue) return this.tokenValue;
    throw new IssueOwnershipGuardError({
      status: 503,
      code: 'issue_ownership_unavailable',
      message:
        'Control API issue ownership guard token is not configured (CONTROL_API_TOKEN_FILE/CONTROL_API_TOKEN); failing closed',
    });
  }

  private async post<T>(
    ctx: OwnershipCallerContext,
    op: 'reserve' | 'bind-card' | 'handoff' | 'release' | 'verify',
    body: Record<string, unknown>,
  ): Promise<T> {
    const token = this.readToken();
    const url = `${this.controlApiUrl}/api/tenants/${encodeURIComponent(ctx.slug)}/issue-ownership/${op}`;
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      'content-type': 'application/json',
      'x-axle-tenant': ctx.slug,
      'x-axle-actor-kind': ctx.actorKind,
    };
    if (ctx.persona) headers['x-axle-persona'] = ctx.persona;
    if (ctx.directHuman) headers['x-axle-direct-human'] = 'true';
    if (ctx.human?.email) headers['x-axle-human-email'] = ctx.human.email;
    if (ctx.human?.subject) headers['x-axle-human-subject'] = ctx.human.subject;
    if (ctx.requestId) headers['x-axle-request-id'] = ctx.requestId;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new IssueOwnershipGuardError({
        status: 503,
        code: 'issue_ownership_unreachable',
        message: `issue ownership guard unreachable (${scrubSecret(msg, token)}); failing closed`,
        canonicalIssue: typeof body.canonicalIssue === 'string' ? body.canonicalIssue : null,
      });
    } finally {
      clearTimeout(timer);
    }

    const raw = await res.text();
    // biome-ignore lint/suspicious/noExplicitAny: parsed Control API error/response JSON
    let parsed: any = null;
    if (raw) {
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = null;
      }
    }

    if (!res.ok) {
      const message =
        typeof parsed?.error === 'string' && parsed.error
          ? scrubSecret(parsed.error, token)
          : `Control API issue ownership guard returned HTTP ${res.status}`;
      throw new IssueOwnershipGuardError({
        status: res.status,
        message,
        code: typeof parsed?.code === 'string' ? parsed.code : 'issue_ownership_hold',
        hold: parsed?.hold !== false,
        canonicalIssue:
          typeof parsed?.canonicalIssue === 'string'
            ? parsed.canonicalIssue
            : typeof body.canonicalIssue === 'string'
              ? body.canonicalIssue
              : null,
        existingOwner: typeof parsed?.existingOwner === 'string' ? parsed.existingOwner : null,
        existingCardId: typeof parsed?.existingCardId === 'string' ? parsed.existingCardId : null,
        existingPrUrl: typeof parsed?.existingPrUrl === 'string' ? parsed.existingPrUrl : null,
      });
    }
    return (parsed ?? {}) as T;
  }

  async reserve(
    ctx: OwnershipCallerContext,
    payload: {
      canonicalIssue: string;
      listId: string;
      boardId?: string | null;
      boardName?: string | null;
      cardName: string;
      cardDescription?: string | null;
      idempotencyKey?: string | null;
      reservationId?: string | null;
      execute?: boolean;
    },
  ): Promise<ReserveResponse> {
    return this.post<ReserveResponse>(ctx, 'reserve', {
      canonicalIssue: payload.canonicalIssue,
      listId: payload.listId,
      boardId: payload.boardId ?? null,
      boardName: payload.boardName ?? null,
      cardName: payload.cardName,
      cardDescription: payload.cardDescription ?? null,
      idempotencyKey: payload.idempotencyKey ?? null,
      reservationId: payload.reservationId ?? null,
      execute: payload.execute ?? true,
    });
  }

  async bindCard(
    ctx: OwnershipCallerContext,
    payload: { canonicalIssue: string; generation: number; cardId: string },
  ): Promise<void> {
    await this.post(ctx, 'bind-card', payload);
  }

  async handoff(
    ctx: OwnershipCallerContext,
    payload: {
      canonicalIssue: string;
      cardId: string;
      boardId?: string | null;
      boardName?: string | null;
      targetPersona?: string | null;
    },
  ): Promise<HandoffResponse> {
    return this.post<HandoffResponse>(ctx, 'handoff', payload);
  }

  async release(
    ctx: OwnershipCallerContext,
    payload: { canonicalIssue: string; generation: number },
  ): Promise<void> {
    await this.post(ctx, 'release', payload);
  }

  async verify(
    ctx: OwnershipCallerContext,
    payload: {
      canonicalIssue: string;
      boardId?: string | null;
      boardName?: string | null;
      currentCardId?: string | null;
    },
  ): Promise<{ ok: boolean; bypassed?: boolean }> {
    return this.post<{ ok: boolean; bypassed?: boolean }>(ctx, 'verify', payload);
  }
}

export function createIssueOwnershipGuard(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: typeof fetch,
): IssueOwnershipGuard {
  const enabled = (env.MCP_PLANKA_ISSUE_OWNERSHIP_ENABLED ?? 'false') === 'true';
  const tenants = (env.MCP_PLANKA_ISSUE_OWNERSHIP_TENANTS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const boards = (env.MCP_PLANKA_ISSUE_OWNERSHIP_BOARDS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const controlApiUrl =
    (env.CONTROL_API_URL ?? DEFAULT_CONTROL_API_URL).trim() || DEFAULT_CONTROL_API_URL;
  const tokenFile = (env.CONTROL_API_TOKEN_FILE ?? '').trim() || null;
  const token = (env.CONTROL_API_TOKEN ?? '').trim() || null;
  const rawTimeout = parseInt(env.CONTROL_API_TIMEOUT_MS ?? '', 10);
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout >= 500 ? rawTimeout : DEFAULT_CONTROL_API_TIMEOUT_MS;
  const tenantPolicyDir = (env.MCP_TENANT_POLICY_DIR ?? '').trim() || null;
  return new IssueOwnershipGuard({
    enabled,
    tenants,
    boards,
    controlApiUrl,
    token,
    tokenFile,
    timeoutMs,
    tenantPolicyDir,
    fetchImpl,
  });
}
