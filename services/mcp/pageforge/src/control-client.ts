/**
 * Typed HTTP client for Hub Control API PageForge & render routes.
 *
 * Forwards:
 *   - Authorization: Bearer <token> (read from CONTROL_API_TOKEN_FILE or CONTROL_API_TOKEN)
 *   - X-Axle-Tenant: <caller.slug>
 *   - X-Axle-Persona: <caller.persona> (when present)
 *   - X-Axle-Request-Id: <caller.requestId> (when present)
 *
 * Never logs or returns tokens; scrubs token-like strings and the configured
 * bearer secret from every error message.
 */
import { readFileSync } from 'node:fs';
import type { ResolvedIdentity } from './tenant-header.js';

export const DEFAULT_CONTROL_API_URL = 'http://control-api.platform.svc.cluster.local:8080';
export const DEFAULT_CONTROL_API_TIMEOUT_MS = 90_000;

export const PAGEFORGE_ID_RE = /^[a-z0-9][a-z0-9-]{2,62}$/;
export const PAGEFORGE_FOLDER_ID_RE = /^(root|[a-z0-9][a-z0-9-]{1,62})$/;

export class PageforgeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PageforgeConfigError';
  }
}

export class PageforgeValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PageforgeValidationError';
  }
}

export class PageforgeHttpError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly currentRevId?: string;
  readonly savedRevId?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    message: string,
    extra: {
      code?: string;
      currentRevId?: string;
      savedRevId?: string;
      details?: Record<string, unknown>;
    } = {},
  ) {
    super(message);
    this.name = 'PageforgeHttpError';
    this.status = status;
    this.code = extra.code;
    this.currentRevId = extra.currentRevId;
    this.savedRevId = extra.savedRevId;
    this.details = extra.details;
  }
}

export function scrubText(text: string, max = 600, extraSecrets: string[] = []): string {
  let out = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, '[REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, '[REDACTED]')
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      '[REDACTED]',
    )
    .replace(
      /"(token|access_token|secret|password|authorization)"\s*:\s*"[^"]*"/gi,
      '"$1":"[REDACTED]"',
    );
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out.slice(0, max);
}

/** Recursively remove base64 / dataBase64 blobs from JSON responses before returning text to models. */
export function stripBase64Fields(value: unknown, depth = 0): unknown {
  if (depth > 12 || value == null) return value;
  if (Array.isArray(value)) return value.map((item) => stripBase64Fields(item, depth + 1));
  if (typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === 'base64' || k === 'dataBase64' || k === 'pngBase64') continue;
    out[k] = stripBase64Fields(v, depth + 1);
  }
  return out;
}

/** Extract a PNG base64 string from a Control API render response (prefers preview, falls back to PNG artifact). */
export function extractPreviewPngBase64(reply: unknown): string | null {
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return null;
  const r = reply as Record<string, unknown>;
  const preview = r.preview;
  if (preview && typeof preview === 'object' && !Array.isArray(preview)) {
    const p = preview as Record<string, unknown>;
    if (p.mimeType === 'image/png' && typeof p.base64 === 'string' && p.base64.length > 0) {
      return p.base64;
    }
  }
  const artifact = r.artifact;
  if (artifact && typeof artifact === 'object' && !Array.isArray(artifact)) {
    const a = artifact as Record<string, unknown>;
    if (a.mimeType === 'image/png' && typeof a.base64 === 'string' && a.base64.length > 0) {
      return a.base64;
    }
  }
  return null;
}

function validateId(raw: string): string {
  const id = raw.trim();
  if (!PAGEFORGE_ID_RE.test(id)) {
    throw new PageforgeValidationError('Invalid PageForge asset id');
  }
  return id;
}

function validateFolderId(raw: string): string {
  const id = raw.trim();
  if (!PAGEFORGE_FOLDER_ID_RE.test(id)) {
    throw new PageforgeValidationError('Invalid PageForge folder id');
  }
  return id;
}

function buildQuery(params: Record<string, string | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') qs.set(k, v);
  }
  const s = qs.toString();
  return s ? `?${s}` : '';
}

export interface ControlApiClientOptions {
  baseUrl?: string;
  token?: string;
  tokenFile?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export function loadControlApiOptions(
  env: NodeJS.ProcessEnv = process.env,
): ControlApiClientOptions {
  const baseUrl = (env.CONTROL_API_URL ?? DEFAULT_CONTROL_API_URL).trim();
  const token = env.CONTROL_API_TOKEN?.trim() || undefined;
  const tokenFile = env.CONTROL_API_TOKEN_FILE?.trim() || undefined;
  const rawTimeout = env.CONTROL_API_TIMEOUT_MS ? Number(env.CONTROL_API_TIMEOUT_MS) : NaN;
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout >= 1000 && rawTimeout <= 180_000
      ? rawTimeout
      : DEFAULT_CONTROL_API_TIMEOUT_MS;
  return { baseUrl, token, tokenFile, timeoutMs };
}

export class ControlApiClient {
  readonly baseUrl: string;
  private readonly tokenValue: string | null;
  private readonly tokenFile: string | null;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: ControlApiClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_CONTROL_API_URL).trim().replace(/\/+$/, '');
    this.tokenValue = opts.token?.trim() || null;
    this.tokenFile = opts.tokenFile?.trim() || null;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_CONTROL_API_TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  get configured(): boolean {
    try {
      return this.readToken().length > 0;
    } catch {
      return false;
    }
  }

  private readToken(): string {
    if (this.tokenFile) {
      let raw: string;
      try {
        raw = readFileSync(this.tokenFile, 'utf8').trim();
      } catch {
        throw new PageforgeConfigError(
          'Control API token file could not be read (CONTROL_API_TOKEN_FILE)',
        );
      }
      if (!raw) {
        throw new PageforgeConfigError('Control API token file is empty (CONTROL_API_TOKEN_FILE)');
      }
      return raw;
    }
    if (this.tokenValue) return this.tokenValue;
    throw new PageforgeConfigError(
      'Control API token is not configured (set CONTROL_API_TOKEN_FILE or CONTROL_API_TOKEN)',
    );
  }

  private tenantBase(ctx: ResolvedIdentity): string {
    return `/api/tenants/${encodeURIComponent(ctx.slug)}`;
  }

  private async request(
    ctx: ResolvedIdentity,
    method: 'GET' | 'POST' | 'PUT',
    pathWithQuery: string,
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const token = this.readToken();
    const url = `${this.baseUrl}${pathWithQuery}`;
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      'x-axle-tenant': ctx.slug,
    };
    if (ctx.persona) headers['x-axle-persona'] = ctx.persona;
    if (ctx.requestId) headers['x-axle-request-id'] = ctx.requestId;
    if (body !== undefined) headers['content-type'] = 'application/json';

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new PageforgeHttpError(
        502,
        `Control API request failed: ${scrubText(msg, 300, [token])}`,
      );
    } finally {
      clearTimeout(timer);
    }

    const rawText = await res.text();
    let parsed: Record<string, unknown> | null = null;
    if (rawText) {
      try {
        const candidate: unknown = JSON.parse(rawText);
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
          parsed = candidate as Record<string, unknown>;
        }
      } catch {
        parsed = null;
      }
    }

    if (!res.ok) {
      const detailRaw =
        typeof parsed?.error === 'string'
          ? parsed.error
          : typeof parsed?.message === 'string'
            ? parsed.message
            : rawText || res.statusText || 'request failed';
      const code = typeof parsed?.code === 'string' ? parsed.code : undefined;
      const currentRevId =
        typeof parsed?.currentRevId === 'string' ? parsed.currentRevId : undefined;
      const savedRevId = typeof parsed?.savedRevId === 'string' ? parsed.savedRevId : undefined;
      const extraDetails: Record<string, unknown> | undefined =
        parsed?.renderDetails && typeof parsed.renderDetails === 'object'
          ? (stripBase64Fields(parsed.renderDetails) as Record<string, unknown>)
          : undefined;
      throw new PageforgeHttpError(res.status, scrubText(detailRaw, 600, [token]), {
        code,
        currentRevId,
        savedRevId,
        details: extraDetails,
      });
    }

    return parsed ?? (rawText ? { text: rawText } : { ok: true });
  }

  // --- Read operations ---

  listFolders(ctx: ResolvedIdentity): Promise<unknown> {
    return this.request(ctx, 'GET', `${this.tenantBase(ctx)}/pageforge/folders`);
  }

  listAssets(
    ctx: ResolvedIdentity,
    args: { folderId?: string; kind?: 'diagrams' | 'mermaid'; q?: string },
  ): Promise<unknown> {
    const folderId = args.folderId ? validateFolderId(args.folderId) : undefined;
    const qs = buildQuery({ folderId, kind: args.kind, q: args.q });
    return this.request(ctx, 'GET', `${this.tenantBase(ctx)}/pageforge/assets${qs}`);
  }

  resolveUrl(ctx: ResolvedIdentity, url: string): Promise<unknown> {
    return this.request(ctx, 'POST', `${this.tenantBase(ctx)}/pageforge/resolve-url`, { url });
  }

  readDiagram(ctx: ResolvedIdentity, idRaw: string): Promise<unknown> {
    const id = validateId(idRaw);
    return this.request(ctx, 'GET', `${this.tenantBase(ctx)}/pageforge/diagrams/${id}`);
  }

  readMermaid(ctx: ResolvedIdentity, idRaw: string): Promise<unknown> {
    const id = validateId(idRaw);
    return this.request(ctx, 'GET', `${this.tenantBase(ctx)}/pageforge/mermaid/${id}`);
  }

  // --- Write operations ---

  createFolder(ctx: ResolvedIdentity, args: { name: string; parentId?: string }): Promise<unknown> {
    const parentId = args.parentId ? validateFolderId(args.parentId) : undefined;
    return this.request(ctx, 'POST', `${this.tenantBase(ctx)}/pageforge/folders`, {
      name: args.name,
      ...(parentId ? { parentId } : {}),
    });
  }

  moveAsset(
    ctx: ResolvedIdentity,
    args: {
      kind: 'diagrams' | 'mermaid';
      id: string;
      folderId: string;
      expectedVersion?: string;
    },
  ): Promise<unknown> {
    const id = validateId(args.id);
    const folderId = validateFolderId(args.folderId);
    return this.request(ctx, 'POST', `${this.tenantBase(ctx)}/pageforge/assets/move`, {
      kind: args.kind,
      id,
      folderId,
      ...(args.expectedVersion ? { expectedVersion: args.expectedVersion } : {}),
    });
  }

  renderDrawio(
    ctx: ResolvedIdentity,
    args: {
      xml: string;
      format?: 'png' | 'svg';
      scale?: 1 | 2;
      background?: 'white' | 'transparent';
      pageIndex?: number;
      maxEdge?: number;
      maxNodes?: number;
    },
  ): Promise<unknown> {
    const body: Record<string, unknown> = {
      xml: args.xml,
      format: args.format ?? 'png',
      scale: args.scale ?? 2,
      includeArtifact: false,
      includePreview: true,
    };
    if (args.background !== undefined) body.background = args.background;
    if (args.pageIndex !== undefined) body.pageIndex = args.pageIndex;
    if (args.maxEdge !== undefined) body.maxEdge = args.maxEdge;
    if (args.maxNodes !== undefined) body.maxNodes = args.maxNodes;
    return this.request(ctx, 'POST', `${this.tenantBase(ctx)}/render/drawio`, body);
  }

  renderMermaid(
    ctx: ResolvedIdentity,
    args: {
      source: string;
      format?: 'png' | 'svg';
      scale?: 1 | 2;
      theme?: 'default' | 'neutral' | 'brand';
    },
  ): Promise<unknown> {
    const body: Record<string, unknown> = {
      source: args.source,
      format: args.format ?? 'png',
      scale: args.scale ?? 2,
      includeArtifact: false,
      includePreview: true,
    };
    if (args.theme !== undefined) body.theme = args.theme;
    return this.request(ctx, 'POST', `${this.tenantBase(ctx)}/render/diagram`, body);
  }

  saveDiagram(
    ctx: ResolvedIdentity,
    args: {
      id?: string;
      xml: string;
      title?: string;
      folderId?: string;
      expectedVersion?: string;
      pngBase64?: string;
      note?: string;
      allowUnverifiedDraft?: boolean;
    },
  ): Promise<unknown> {
    const body: Record<string, unknown> = { xml: args.xml };
    if (args.title !== undefined) body.title = args.title;
    if (args.folderId !== undefined) body.folderId = validateFolderId(args.folderId);
    if (args.pngBase64 !== undefined) body.pngBase64 = args.pngBase64;
    if (args.note !== undefined) body.note = args.note;
    if (args.allowUnverifiedDraft !== undefined) {
      body.allowUnverifiedDraft = args.allowUnverifiedDraft;
    }

    if (args.id !== undefined) {
      const id = validateId(args.id);
      if (!args.expectedVersion?.trim()) {
        throw new PageforgeValidationError(
          'expectedVersion is required when updating an existing diagram',
        );
      }
      body.expectedVersion = args.expectedVersion.trim();
      return this.request(ctx, 'PUT', `${this.tenantBase(ctx)}/pageforge/diagrams/${id}`, body);
    }
    return this.request(ctx, 'POST', `${this.tenantBase(ctx)}/pageforge/diagrams`, body);
  }

  saveMermaid(
    ctx: ResolvedIdentity,
    args: {
      id?: string;
      source: string;
      title?: string;
      folderId?: string;
      expectedVersion?: string;
      pngBase64?: string;
      svg?: string;
      note?: string;
      allowUnverifiedDraft?: boolean;
    },
  ): Promise<unknown> {
    const body: Record<string, unknown> = { source: args.source };
    if (args.title !== undefined) body.title = args.title;
    if (args.folderId !== undefined) body.folderId = validateFolderId(args.folderId);
    if (args.pngBase64 !== undefined) body.pngBase64 = args.pngBase64;
    if (args.svg !== undefined) body.svg = args.svg;
    if (args.note !== undefined) body.note = args.note;
    if (args.allowUnverifiedDraft !== undefined) {
      body.allowUnverifiedDraft = args.allowUnverifiedDraft;
    }

    if (args.id !== undefined) {
      const id = validateId(args.id);
      if (!args.expectedVersion?.trim()) {
        throw new PageforgeValidationError(
          'expectedVersion is required when updating an existing mermaid diagram',
        );
      }
      body.expectedVersion = args.expectedVersion.trim();
      return this.request(ctx, 'PUT', `${this.tenantBase(ctx)}/pageforge/mermaid/${id}`, body);
    }
    return this.request(ctx, 'POST', `${this.tenantBase(ctx)}/pageforge/mermaid`, body);
  }
}
