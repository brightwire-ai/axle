/**
 * Fake Google for tests (no network beyond 127.0.0.1): metadata server, IAM Credentials
 * signJwt, OAuth token exchange, Drive REST v3 and Docs REST v1 over the recorded fixture
 * (src/test/fixtures/drive-v3.json). Writes apply to an in-memory copy; every request is
 * recorded with method, path, bearer token and JSON body.
 *
 * Identity model: the token exchange accepts either
 *   - a keyless assertion `fake.<base64url payload>.sig-<gsa>` produced by the fake signJwt
 *     (the fake signs as whatever service account the URL names, and records it), or
 *   - a real RS256 JWT, verified against the public key registered for its `iss`
 *     (registerKey) — the service-account-key mode.
 * Each access token remembers {iss, sub}; Drive/Docs calls without a known bearer answer 401,
 * so a test can prove which identity performed a call (tenant isolation).
 */

import { createPublicKey, type KeyObject, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DocsError, FakeDoc } from './fake-docs.js';

const here = dirname(fileURLToPath(import.meta.url));
export const FIXTURE = JSON.parse(
  readFileSync(join(here, '..', '..', 'src', 'test', 'fixtures', 'drive-v3.json'), 'utf8'),
);

export const META_TOKEN = 'ya29.META-TOKEN-must-never-appear-in-output-0000000000';
export const FOLDER = 'application/vnd.google-apps.folder';
export const GDOC = 'application/vnd.google-apps.document';
export const GSHEET = 'application/vnd.google-apps.spreadsheet';
export const GSLIDES = 'application/vnd.google-apps.presentation';

export interface Seen {
  method: string;
  path: string;
  bearer: string | undefined;
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  body: any;
  /** Identity behind the bearer (null for auth endpoints / unknown tokens). */
  identity: { iss: string; sub?: string } | null;
}

function b64url(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64url');
}
function fromB64url(s: string): string {
  return Buffer.from(s, 'base64url').toString('utf8');
}

export class FakeGoogle {
  readonly seen: Seen[] = [];
  private server: http.Server | null = null;
  private seq = 100;
  baseUrl = '';
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  fixture: any;
  /** Access tokens minted by /oauth/token -> identity. */
  readonly tokens = new Map<string, { iss: string; sub?: string }>();
  /** Scope string the token was minted with (Meet vs Drive). Not part of `tokens`, so existing assertions stay. */
  readonly tokenScopes = new Map<string, string>();
  /** Meet REST fixtures. Empty unless a test fills them. */
  meetStatus = 200;
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  meetRecords: any[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  readonly meetTranscripts = new Map<string, any[]>();
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  readonly meetEntries = new Map<string, any[]>();
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  readonly meetParticipants = new Map<string, any[]>();
  readonly meetSpaces = new Map<string, { meetingCode?: string; meetingUri?: string }>();
  /** When > 0, entries.list returns at most this many rows so tests can force pagination. */
  meetEntryPageCap = 0;
  /** Signed assertions requested through the fake signJwt (payload claims by GSA). */
  readonly signRequests: {
    gsa: string;
    bearer: string | undefined;
    claims: Record<string, unknown>;
  }[] = [];
  private keys = new Map<string, KeyObject>();
  /** Force statuses for tests. */
  signJwtStatus = 200;
  exchangeStatus = 200;
  driveStatus = 200;
  /** permissions.create only. 200 applies the grant; anything else fails that call. */
  permissionStatus = 200;
  permissionMessage =
    'The user does not have permission to share the item because the shared drive restricts sharing. token=ya29.SECRET-TOKEN-should-not-leak';
  /**
   * Off by default: an anyone grant is a test failure everywhere (gdrive_share must never make
   * one). Only gdrive_doc_insert_image's transient PNG grant may have it, and its test turns
   * it on.
   */
  allowAnyoneGrant = false;
  /** When true, permissions.create applies the grant server-side then returns malformed empty JSON. */
  permissionPostCorrupt = false;
  /** Number of permissions.delete calls to fail with HTTP 500 before succeeding. */
  permissionDeleteFailures = 0;
  /** When > 0, permissions.list returns at most this many items per page with nextPageToken. */
  permissionListPageSize = 0;

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  constructor(fixture: any = FIXTURE) {
    this.fixture = structuredClone(fixture);
  }

  /** Register the public key the exchange verifies RS256 assertions from `iss` with. */
  registerKey(iss: string, publicKeyPem: string): void {
    this.keys.set(iss, createPublicKey(publicKeyPem));
  }

  async start(): Promise<this> {
    this.server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        try {
          this.handle(req, res, raw);
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        } catch (e: any) {
          this.json(res, 500, { error: { code: 500, message: String(e?.message ?? e) } });
        }
      });
    });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', () => r()));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const port = (this.server!.address() as { port: number }).port;
    this.baseUrl = `http://127.0.0.1:${port}`;
    return this;
  }

  stop(): void {
    this.server?.close();
  }

  /** Env overrides pointing a server/policy at this fake. */
  env(): Record<string, string> {
    return {
      GCE_METADATA_URL: `${this.baseUrl}/metadata/token`,
      GOOGLE_IAMCREDENTIALS_BASE: `${this.baseUrl}/iam/v1`,
      GOOGLE_OAUTH_TOKEN_URL: `${this.baseUrl}/oauth/token`,
      GDRIVE_API_BASE: `${this.baseUrl}/drive/v3`,
      GDOCS_API_BASE: `${this.baseUrl}/docs/v1`,
      GSHEETS_API_BASE: `${this.baseUrl}/sheets/v4`,
      GSLIDES_API_BASE: `${this.baseUrl}/slides/v1`,
      GMEET_API_BASE: `${this.baseUrl}/meet/v2`,
      GDRIVE_UPLOAD_API_BASE: `${this.baseUrl}/upload/drive/v3`,
    };
  }

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  file(id: string): any | undefined {
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    return this.fixture.files.find((f: any) => f.id === id);
  }
  private models = new Map<string, FakeDoc>();
  /** The structural model of a Google Doc (fixture documents are loaded on first use). */
  doc(id: string): FakeDoc | undefined {
    const hit = this.models.get(id);
    if (hit) return hit;
    const json = this.fixture.docs[id];
    if (!json) return undefined;
    const d = FakeDoc.fromJson(json);
    this.models.set(id, d);
    return d;
  }
  /** Plain text of a Google Doc (every paragraph, table cells included). */
  docText(id: string): string {
    return this.doc(id)?.text() ?? '';
  }
  /** Every batchUpdate request list sent to a document, in order. */
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  batches(id: string): any[][] {
    return this.seen
      .filter((x) => x.path === `/docs/v1/documents/${id}:batchUpdate`)
      .map((x) => x.body.requests);
  }
  since(from: number): Seen[] {
    return this.seen.slice(from);
  }

  private json(
    res: http.ServerResponse,
    status: number,
    body: unknown,
    contentType = 'application/json',
  ): void {
    res.writeHead(status, { 'content-type': contentType });
    res.end(Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body));
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse, raw: string): void {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = (req.method ?? 'GET').toUpperCase();
    const auth = req.headers.authorization;
    const bearer =
      typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : undefined;
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    let body: any;
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    const identity = bearer ? (this.tokens.get(bearer) ?? null) : null;
    this.seen.push({ method, path: url.pathname + (url.search || ''), bearer, body, identity });
    const p = url.pathname;

    // ─── metadata server ───
    if (p === '/metadata/token') {
      if (req.headers['metadata-flavor'] !== 'Google')
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 403, 'missing Metadata-Flavor', 'text/plain');
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 200, {
        access_token: META_TOKEN,
        expires_in: 3599,
        token_type: 'Bearer',
      });
    }
    // ─── IAM Credentials signJwt ───
    const sign = p.match(/^\/iam\/v1\/projects\/-\/serviceAccounts\/([^/]+):signJwt$/);
    if (sign) {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const gsa = decodeURIComponent(sign[1]!);
      if (bearer !== META_TOKEN)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 401, {
          error: {
            code: 401,
            message: 'Request had invalid authentication credentials.',
            status: 'UNAUTHENTICATED',
          },
        });
      if (this.signJwtStatus !== 200)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, this.signJwtStatus, {
          error: {
            code: this.signJwtStatus,
            message: `Permission 'iam.serviceAccounts.signJwt' denied on resource (or it may not exist). token=${META_TOKEN}`,
            status: 'PERMISSION_DENIED',
          },
        });
      const claims = JSON.parse(body.payload);
      this.signRequests.push({ gsa, bearer, claims });
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 200, {
        keyId: 'k1',
        signedJwt: `fake.${b64url(JSON.stringify(claims))}.${b64url(`sig-${gsa}`)}`,
      });
    }
    // ─── OAuth token exchange ───
    if (p === '/oauth/token') {
      const form = new URLSearchParams(typeof body === 'string' ? body : '');
      if (form.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:jwt-bearer')
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 400, { error: 'unsupported_grant_type' });
      const assertion = form.get('assertion') ?? '';
      if (this.exchangeStatus !== 200)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, this.exchangeStatus, {
          error: 'unauthorized_client',
          error_description:
            'Client is unauthorized to retrieve access tokens using this method, or client not authorized for any of the scopes requested.',
          assertion,
        });
      const parts = assertion.split('.');
      if (parts.length !== 3)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 400, { error: 'invalid_grant', error_description: 'Invalid JWT' });
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      let claims: any;
      if (parts[0] === 'fake') {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        claims = JSON.parse(fromB64url(parts[1]!));
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        if (fromB64url(parts[2]!) !== `sig-${claims.iss}`)
          // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
          return this.json(res, 400, {
            error: 'invalid_grant',
            error_description: 'Invalid JWT Signature.',
          });
      } else {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        claims = JSON.parse(fromB64url(parts[1]!));
        const key = this.keys.get(claims.iss);
        if (!key)
          // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
          return this.json(res, 400, {
            error: 'invalid_grant',
            error_description: `Invalid JWT Signature (unknown iss ${claims.iss}).`,
          });
        const ok = verify(
          'RSA-SHA256',
          Buffer.from(`${parts[0]}.${parts[1]}`),
          key,
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          Buffer.from(parts[2]!, 'base64url'),
        );
        if (!ok)
          // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
          return this.json(res, 400, {
            error: 'invalid_grant',
            error_description: 'Invalid JWT Signature.',
          });
      }
      if (
        typeof claims.exp !== 'number' ||
        typeof claims.iat !== 'number' ||
        claims.exp - claims.iat > 3600
      )
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 400, {
          error: 'invalid_grant',
          error_description: 'Invalid JWT: exp',
        });
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      if (!claims.scope) return this.json(res, 400, { error: 'invalid_scope' });
      const token = `ya29.${claims.iss.split('@')[0]}-${
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        claims.sub ? 'as-' + claims.sub.split('@')[0] : 'self'
      }-${++this.seq}`;
      this.tokens.set(token, { iss: claims.iss, sub: claims.sub });
      this.tokenScopes.set(token, String(claims.scope ?? ''));
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 200, { access_token: token, expires_in: 3599, token_type: 'Bearer' });
    }

    // ─── everything below needs a minted bearer ───
    if (!identity)
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 401, {
        error: {
          code: 401,
          message: 'Request had invalid authentication credentials. Expected OAuth 2 access token.',
          status: 'UNAUTHENTICATED',
        },
      });
    // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
    if (p.startsWith('/meet/')) return this.meetRoute(res, method, p, url, bearer);
    if (this.driveStatus !== 200)
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, this.driveStatus, {
        error: { code: this.driveStatus, message: 'forced by test', status: 'FORCED' },
      });

    // ─── Drive v3 ───
    if (p === '/drive/v3/files' && method === 'GET') {
      const q = url.searchParams.get('q') ?? '';
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      let files = this.fixture.files.filter((f: any) => !f.trashed);
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      if (/trashed\s*=\s*true/.test(q)) files = this.fixture.files.filter((f: any) => f.trashed);
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const parents = [...q.matchAll(/'([^']+)'\s+in\s+parents/g)].map((m) => m[1]!);
      if (parents.length)
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        files = files.filter((f: any) =>
          (f.parents ?? []).some((pp: string) => parents.includes(pp)),
        );
      const fullText = q.match(/fullText\s+contains\s+'((?:[^'\\]|\\.)*)'/);
      if (fullText) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const term = fullText[1]!.replace(/\\'/g, "'").toLowerCase();
        files = files.filter(
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          (f: any) =>
            f.name.toLowerCase().includes(term) ||
            this.docText(f.id).toLowerCase().includes(term) ||
            (this.fixture.media[f.id] ?? '').toLowerCase().includes(term),
        );
      }
      const nameContains = q.match(/name\s+contains\s+'((?:[^'\\]|\\.)*)'/);
      if (nameContains) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const term = nameContains[1]!.replace(/\\'/g, "'").toLowerCase();
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        files = files.filter((f: any) => f.name.toLowerCase().includes(term));
      }
      const mime = q.match(/mimeType\s*=\s*'([^']+)'/);
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      if (mime) files = files.filter((f: any) => f.mimeType === mime[1]);
      const modifiedMin = q.match(/modifiedTime\s*>=\s*'([^']+)'/);
      const modifiedMax = q.match(/modifiedTime\s*<=\s*'([^']+)'/);
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      if (modifiedMin) files = files.filter((f: any) => (f.modifiedTime ?? '') >= modifiedMin[1]);
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      if (modifiedMax) files = files.filter((f: any) => (f.modifiedTime ?? '') <= modifiedMax[1]);
      // drive.meet.readonly sees only files Meet created. A Drive-scoped token is unchanged.
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      if (this.meetScoped(bearer)) files = files.filter((f: any) => f.meetArtifact === true);
      const pageSize = parseInt(url.searchParams.get('pageSize') ?? '100', 10);
      const start = parseInt(url.searchParams.get('pageToken') ?? '0', 10);
      const page = files.slice(start, start + pageSize);
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 200, {
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        files: page.map((f: any) => this.pick(f, url.searchParams.get('fields'))),
        ...(start + page.length < files.length
          ? { nextPageToken: String(start + page.length) }
          : {}),
      });
    }
    if (p === '/drive/v3/files' && method === 'POST') {
      if (!body?.name || typeof body.name !== 'string')
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 400, { error: { code: 400, message: 'name required' } });
      const parents: string[] = body.parents ?? [];
      for (const pid of parents)
        if (!this.file(pid))
          // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
          return this.json(res, 404, {
            error: { code: 404, message: `File not found: ${pid}.`, status: 'NOT_FOUND' },
          });
      const id = `${body.mimeType === FOLDER ? 'fld' : body.mimeType === GDOC ? 'doc' : body.mimeType === GSHEET ? 'sheet' : 'file'}-new-${++this.seq}`;
      const f = {
        id,
        name: body.name,
        mimeType: body.mimeType ?? 'application/octet-stream',
        parents,
        modifiedTime: '2026-09-22T12:00:00.000Z',
        webViewLink:
          body.mimeType === FOLDER
            ? `https://drive.google.com/drive/folders/${id}`
            : body.mimeType === GDOC
              ? `https://docs.google.com/document/d/${id}/edit`
              : body.mimeType === GSHEET
                ? `https://docs.google.com/spreadsheets/d/${id}/edit`
                : `https://drive.google.com/file/d/${id}/view`,
      };
      this.fixture.files.push(f);
      if (body.mimeType === GDOC) this.models.set(id, FakeDoc.empty(id, body.name));
      if (body.mimeType === GSHEET)
        this.fixture.sheets[id] = {
          title: body.name,
          sheets: [{ sheetId: 0, title: 'Sheet1', rows: [] }],
        };
      if (body.mimeType === GSLIDES)
        // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
        (this.fixture.slides ??= {})[id] = {
          revisionId: 'srev-0',
          slides: [{ objectId: 'p', layout: 'TITLE', elements: [], notes: '', texts: [] }],
        };
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 200, this.pick(f, url.searchParams.get('fields')));
    }
    const fileMatch = p.match(/^\/drive\/v3\/files\/([^/]+)$/);
    if (fileMatch && method === 'GET') {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const f = this.file(decodeURIComponent(fileMatch[1]!));
      if (!f)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 404, {
          error: { code: 404, message: `File not found: ${fileMatch[1]}.`, status: 'NOT_FOUND' },
        });
      if (this.meetScoped(bearer) && !f.meetArtifact)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 403, {
          error: {
            code: 403,
            message: 'The user does not have sufficient permissions for this file.',
            status: 'PERMISSION_DENIED',
          },
        });
      if (url.searchParams.get('alt') === 'media') {
        const media = this.fixture.media[f.id];
        if (media === undefined)
          // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
          return this.json(res, 403, {
            error: {
              code: 403,
              message:
                'Only files with binary content can be downloaded. Use Export with Docs Editors files.',
              status: 'FAILED_PRECONDITION',
            },
          });
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 200, media, f.mimeType);
      }
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 200, this.pick(f, url.searchParams.get('fields')));
    }
    const exportMatch = p.match(/^\/drive\/v3\/files\/([^/]+)\/export$/);
    if (exportMatch && method === 'GET') {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const f = this.file(decodeURIComponent(exportMatch[1]!));
      if (!f)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 404, {
          error: { code: 404, message: 'File not found.', status: 'NOT_FOUND' },
        });
      if (this.meetScoped(bearer) && !f.meetArtifact)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 403, {
          error: {
            code: 403,
            message: 'The user does not have sufficient permissions for this file.',
            status: 'PERMISSION_DENIED',
          },
        });
      if (
        f.mimeType === GSHEET &&
        url.searchParams.get('mimeType') ===
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      ) {
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(
          res,
          200,
          'fake xlsx bytes',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        );
      }
      if (f.mimeType === GSLIDES && url.searchParams.get('mimeType') === 'text/plain')
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(
          res,
          200,
          '\uFEFF' +
            (this.fixture.slides?.[f.id]?.slides ?? [])
              // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
              .map((sl: any) => sl.elements.map((e: any) => e.text).join('\n'))
              .join('\n\n'),
          'text/plain',
        );
      if (f.mimeType === GSHEET && url.searchParams.get('mimeType') === 'text/csv')
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(
          res,
          200,
          (this.fixture.sheets[f.id]?.sheets[0]?.rows ?? [])
            // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
            .map((r: any[]) => r.join(','))
            .join('\n'),
          'text/csv',
        );
      if (f.mimeType !== GDOC)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 403, {
          error: {
            code: 403,
            message: 'Export only supports Docs Editors files.',
            status: 'FAILED_PRECONDITION',
          },
        });
      if (
        url.searchParams.get('mimeType') ===
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      )
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 200, 'fake docx bytes', 'application/octet-stream');
      if (url.searchParams.get('mimeType') !== 'text/plain')
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 400, {
          error: { code: 400, message: 'unsupported export mimeType' },
        });
      // Google's text/plain export starts with a BOM.
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 200, '﻿' + this.docText(f.id), 'text/plain');
    }
    const commentMatch = p.match(/^\/drive\/v3\/files\/([^/]+)\/comments$/);
    if (commentMatch && method === 'POST') {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const f = this.file(decodeURIComponent(commentMatch[1]!));
      if (!f)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 404, {
          error: { code: 404, message: 'File not found.', status: 'NOT_FOUND' },
        });
      if (!url.searchParams.get('fields'))
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 400, {
          error: {
            code: 400,
            message: "The 'fields' parameter is required for this method.",
            status: 'INVALID_ARGUMENT',
          },
        });
      if (!body?.content)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 400, { error: { code: 400, message: 'content required' } });
      const c = {
        id: `cmt-${++this.seq}`,
        content: body.content,
        createdTime: '2026-09-22T12:00:00.000Z',
        author: { displayName: identity.sub ?? identity.iss, me: true },
        resolved: false,
      };
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      (this.fixture.comments[f.id] ??= []).push(c);
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 200, c);
    }

    // ─── Drive v3: file management (PATCH, copy, revisions, permissions, comment threads, uploads) ───
    if (fileMatch && method === 'PATCH') {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const f = this.file(decodeURIComponent(fileMatch[1]!));
      if (!f)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 404, {
          error: { code: 404, message: 'File not found.', status: 'NOT_FOUND' },
        });
      const add = url.searchParams.get('addParents');
      const remove = url.searchParams.get('removeParents');
      if (add) {
        if (!this.file(add))
          // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
          return this.json(res, 404, {
            error: { code: 404, message: `File not found: ${add}.`, status: 'NOT_FOUND' },
          });
        f.parents = [
          ...(f.parents ?? []).filter((x: string) => !(remove ?? '').split(',').includes(x)),
          add,
        ];
      }
      if (body && typeof body === 'object') {
        if (typeof body.name === 'string') f.name = body.name;
        if (typeof body.trashed === 'boolean') f.trashed = body.trashed;
      }
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 200, this.pick(f, url.searchParams.get('fields')));
    }
    const copyMatch = p.match(/^\/drive\/v3\/files\/([^/]+)\/copy$/);
    if (copyMatch && method === 'POST') {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const src = this.file(decodeURIComponent(copyMatch[1]!));
      if (!src)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 404, {
          error: { code: 404, message: 'File not found.', status: 'NOT_FOUND' },
        });
      const id = `copy-${++this.seq}`;
      const f = {
        ...src,
        id,
        name: body?.name ?? `Copy of ${src.name}`,
        parents: body?.parents ?? src.parents,
        mimeType: body?.mimeType ?? src.mimeType,
        webViewLink: `https://drive.google.com/file/d/${id}/view`,
        trashed: null,
      };
      this.fixture.files.push(f);
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 200, this.pick(f, url.searchParams.get('fields')));
    }
    const revMatch = p.match(/^\/drive\/v3\/files\/([^/]+)\/revisions$/);
    if (revMatch && method === 'GET') {
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 200, {
        revisions: [
          {
            id: '1',
            modifiedTime: '2026-09-01T00:00:00.000Z',
            lastModifyingUser: { displayName: 'Ana' },
          },
          {
            id: '2',
            modifiedTime: '2026-10-01T00:00:00.000Z',
            lastModifyingUser: { displayName: 'Ben' },
          },
        ],
      });
    }
    const permList = p.match(/^\/drive\/v3\/files\/([^/]+)\/permissions$/);
    const permOne = p.match(/^\/drive\/v3\/files\/([^/]+)\/permissions\/([^/]+)$/);
    if (permList || permOne) {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const fid = decodeURIComponent((permList ?? permOne)![1]!);
      if (!this.file(fid))
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 404, {
          error: { code: 404, message: 'File not found.', status: 'NOT_FOUND' },
        });
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      const perms: any[] = ((this.fixture.permissions ??= {})[fid] ??= [
        {
          id: 'perm-owner',
          type: 'user',
          role: 'owner',
          emailAddress: 'owner@alpha.example.test',
          permissionDetails: [{ inherited: false }],
        },
        {
          id: 'perm-drive',
          type: 'group',
          role: 'writer',
          emailAddress: 'team@alpha.example.test',
          permissionDetails: [{ inherited: true }],
        },
      ]);
      if (permList && method === 'GET') {
        if (this.permissionListPageSize > 0) {
          const rawStart = Number.parseInt(url.searchParams.get('pageToken') ?? '0', 10);
          const start = Number.isFinite(rawStart) && rawStart >= 0 ? rawStart : 0;
          const rawSize = Number.parseInt(
            url.searchParams.get('pageSize') ?? String(this.permissionListPageSize),
            10,
          );
          const size = Math.min(
            this.permissionListPageSize,
            Number.isFinite(rawSize) && rawSize > 0 ? rawSize : this.permissionListPageSize,
          );
          const page = perms.slice(start, start + size);
          const nextPageToken =
            start + page.length < perms.length ? String(start + page.length) : undefined;
          // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
          return this.json(res, 200, {
            permissions: page,
            ...(nextPageToken ? { nextPageToken } : {}),
          });
        }
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 200, { permissions: perms });
      }
      if (permList && method === 'POST') {
        if (this.permissionStatus !== 200) {
          // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
          return this.json(res, this.permissionStatus, {
            error: {
              code: this.permissionStatus,
              message: this.permissionMessage,
              errors: [{ reason: 'shareOutNotPermitted', message: this.permissionMessage }],
              status: 'PERMISSION_DENIED',
            },
          });
        }
        if (body?.type === 'anyone' && !this.allowAnyoneGrant)
          // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
          return this.json(res, 400, {
            error: {
              code: 400,
              message:
                "fake: anyone grants are a test failure (only gdrive_doc_insert_image's transient PNG grant may create one)",
            },
          });
        const g = {
          id: `perm-${++this.seq}`,
          type: body.type,
          role: body.role,
          emailAddress: body.emailAddress,
          domain: body.domain,
          permissionDetails: [{ inherited: false }],
        };
        perms.push(g);
        if (this.permissionPostCorrupt) {
          res.writeHead(200, { 'content-type': 'application/json' });
          return void res.end('{not-json');
        }
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 200, g);
      }
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const g = perms.find((x) => x.id === decodeURIComponent(permOne![2]!));
      if (!g)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 404, {
          error: { code: 404, message: 'Permission not found.', status: 'NOT_FOUND' },
        });
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      if (method === 'GET') return this.json(res, 200, g);
      if (method === 'DELETE') {
        if (this.permissionDeleteFailures > 0) {
          this.permissionDeleteFailures -= 1;
          // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
          return this.json(res, 500, {
            error: { code: 500, message: 'Transient backend error.', status: 'INTERNAL' },
          });
        }
        perms.splice(perms.indexOf(g), 1);
        res.writeHead(204);
        return void res.end();
      }
    }
    if (commentMatch && method === 'GET') {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const f = this.file(decodeURIComponent(commentMatch[1]!));
      if (!f)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 404, {
          error: { code: 404, message: 'File not found.', status: 'NOT_FOUND' },
        });
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 200, { comments: this.fixture.comments[f.id] ?? [] });
    }
    const replyMatch = p.match(/^\/drive\/v3\/files\/([^/]+)\/comments\/([^/]+)\/replies$/);
    if (replyMatch && method === 'POST') {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const c = (this.fixture.comments[decodeURIComponent(replyMatch[1]!)] ?? []).find(
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        (x: any) => x.id === decodeURIComponent(replyMatch[2]!),
      );
      if (!c)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 404, {
          error: { code: 404, message: 'Comment not found.', status: 'NOT_FOUND' },
        });
      const r = {
        id: `rep-${++this.seq}`,
        content: body?.content,
        action: body?.action,
        createdTime: '2026-10-08T12:00:00.000Z',
      };
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      (c.replies ??= []).push(r);
      if (body?.action === 'resolve') c.resolved = true;
      if (body?.action === 'reopen') c.resolved = false;
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 200, r);
    }
    const up = p.match(/^\/upload\/drive\/v3\/files(?:\/([^/]+))?$/);
    if (up) {
      if (url.searchParams.get('uploadType') !== 'multipart')
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 400, { error: { code: 400, message: 'uploadType' } });
      const text = typeof body === 'string' ? body : JSON.stringify(body);
      const parts = text.split(/\r\n--[^\r\n]+/);
      const metaPart = text.match(
        /Content-Type: application\/json; charset=UTF-8\r\n\r\n(.*?)\r\n--/s,
      );
      const mediaPart = text.match(
        /\r\n--[^\r\n]+\r\nContent-Type: ([^\r\n]+)\r\n\r\n([\s\S]*)\r\n--[^\r\n]+--$/,
      );
      if (!metaPart || !mediaPart || parts.length < 2)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 400, { error: { code: 400, message: 'bad multipart' } });
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const meta = JSON.parse(metaPart[1]!);
      if (method === 'POST' && !up[1]) {
        for (const pid of meta.parents ?? [])
          if (!this.file(pid))
            // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
            return this.json(res, 404, {
              error: { code: 404, message: `File not found: ${pid}.` },
            });
        const id = `upl-${++this.seq}`;
        const f = {
          id,
          name: meta.name,
          mimeType: meta.mimeType ?? mediaPart[1],
          parents: meta.parents ?? [],
          webViewLink: `https://drive.google.com/file/d/${id}/view`,
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          size: String(mediaPart[2]!.length),
        };
        this.fixture.files.push(f);
        this.fixture.media[id] = mediaPart[2];
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 200, this.pick(f, url.searchParams.get('fields')));
      }
      if (method === 'PATCH' && up[1]) {
        const f = this.file(decodeURIComponent(up[1]));
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        if (!f) return this.json(res, 404, { error: { code: 404, message: 'File not found.' } });
        if (meta.name) f.name = meta.name;
        this.fixture.media[f.id] = mediaPart[2];
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        f.size = String(mediaPart[2]!.length);
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 200, this.pick(f, url.searchParams.get('fields')));
      }
    }

    // ─── Docs v1 ───
    const docMatch = p.match(/^\/docs\/v1\/documents\/([^/:]+)$/);
    if (docMatch && method === 'GET') {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const d = this.doc(decodeURIComponent(docMatch[1]!));
      if (!d)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 404, {
          error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' },
        });
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 200, d.toJson());
    }
    const batch = p.match(/^\/docs\/v1\/documents\/([^/:]+):batchUpdate$/);
    if (batch && method === 'POST') {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const d = this.doc(decodeURIComponent(batch[1]!));
      if (!d)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 404, {
          error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' },
        });
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      const requests: any[] = body?.requests ?? [];
      if (!requests.length)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 400, {
          error: {
            code: 400,
            message: 'Must specify at least one request.',
            status: 'INVALID_ARGUMENT',
          },
        });
      const required = body?.writeControl?.requiredRevisionId;
      if (required && required !== d.revisionId)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 400, {
          error: {
            code: 400,
            message: 'The document was modified since the required revision.',
            status: 'FAILED_PRECONDITION',
          },
        });
      // A batchUpdate is atomic: one invalid request and nothing is applied.
      const saved = structuredClone(d.body);
      const savedStyles = structuredClone(d.namedStyles);
      const savedHeaders = structuredClone(d.headers);
      const savedHeaderId = d.defaultHeaderId;
      const savedImages = structuredClone(d.headerImages);
      const replies: unknown[] = [];
      for (let i = 0; i < requests.length; i++) {
        try {
          d.lastReply = undefined;
          d.apply(requests[i]);
          replies.push(d.lastReply ?? {});
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        } catch (e: any) {
          d.body = saved;
          d.namedStyles = savedStyles;
          d.headers = savedHeaders;
          d.defaultHeaderId = savedHeaderId;
          d.headerImages = savedImages;
          if (!(e instanceof DocsError)) throw e;
          // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
          return this.json(res, 400, {
            error: {
              code: 400,
              message: `Invalid requests[${i}]: ${e.message}`,
              status: 'INVALID_ARGUMENT',
            },
          });
        }
      }
      d.revisionId = `rev-${++this.seq}`;
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 200, {
        documentId: d.documentId,
        replies,
        writeControl: { requiredRevisionId: d.revisionId },
      });
    }

    // ─── Sheets v4 ───
    const sp = p.match(/^\/sheets\/v4\/spreadsheets\/([^/:]+)(.*)$/);
    if (sp) {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const book = this.fixture.sheets[decodeURIComponent(sp[1]!)];
      if (!book)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 404, {
          error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' },
        });
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const rest = sp[2]!;
      const bad = (message: string) =>
        this.json(res, 400, { error: { code: 400, message, status: 'INVALID_ARGUMENT' } });
      if (rest === '' && method === 'GET') {
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 200, {
          properties: { title: book.title },
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          sheets: book.sheets.map((sh: any, index: number) => ({
            properties: {
              sheetId: sh.sheetId,
              title: sh.title,
              index,
              gridProperties: { rowCount: 1000, columnCount: 26 },
            },
          })),
        });
      }
      if (rest === ':batchUpdate' && method === 'POST') {
        const replies: unknown[] = [];
        for (const r of body?.requests ?? []) {
          if (r.addSheet) {
            const title = r.addSheet.properties?.title;
            if (
              // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
              book.sheets.some((sh: any) => sh.title.toLowerCase() === String(title).toLowerCase())
            )
              // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
              return bad(
                `Invalid requests[0].addSheet: A sheet with the name "${title}" already exists. Please enter another name.`,
              );
            const sheetId = 1000 + ++this.seq;
            book.sheets.push({ sheetId, title, rows: [] });
            replies.push({ addSheet: { properties: { sheetId, title } } });
          } else if (r.updateSheetProperties) {
            const sh = book.sheets.find(
              // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
              (x: any) => x.sheetId === r.updateSheetProperties.properties?.sheetId,
            );
            // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
            if (!sh) return bad('No grid with id');
            if (r.updateSheetProperties.fields === 'title')
              sh.title = r.updateSheetProperties.properties.title;
            else
              sh.gridProperties = {
                ...(sh.gridProperties ?? {}),
                ...r.updateSheetProperties.properties.gridProperties,
              };
            replies.push({});
          } else if (r.deleteSheet) {
            // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
            const i = book.sheets.findIndex((x: any) => x.sheetId === r.deleteSheet.sheetId);
            // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
            if (i < 0) return bad('No grid with id');
            if (book.sheets.length === 1)
              // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
              return bad("You can't remove all the sheets in a document.");
            book.sheets.splice(i, 1);
            replies.push({});
          } else if (r.insertDimension || r.deleteDimension) {
            const range = (r.insertDimension ?? r.deleteDimension).range;
            // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
            const sh = book.sheets.find((x: any) => x.sheetId === range.sheetId);
            // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
            if (!sh) return bad('No grid with id');
            const n = range.endIndex - range.startIndex;
            if (range.dimension === 'ROWS') {
              if (r.insertDimension)
                sh.rows.splice(range.startIndex, 0, ...Array.from({ length: n }, () => []));
              else sh.rows.splice(range.startIndex, n);
            } else {
              for (const row of sh.rows) {
                if (r.insertDimension)
                  row.splice(range.startIndex, 0, ...Array.from({ length: n }, () => ''));
                else row.splice(range.startIndex, n);
              }
            }
            replies.push({});
          } else if (r.updateCells) {
            const g = r.updateCells.range;
            // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
            const sh = book.sheets.find((x: any) => x.sheetId === g.sheetId);
            // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
            if (!sh) return bad('No grid with id');
            if (String(r.updateCells.fields).includes('userEnteredValue')) {
              // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
              sh.rows.forEach((row: any[], ri: number) => {
                if (ri < (g.startRowIndex ?? 0) || ri >= (g.endRowIndex ?? Infinity)) return;
                for (
                  let ci = g.startColumnIndex ?? 0;
                  ci < Math.min(row.length, g.endColumnIndex ?? Infinity);
                  ci++
                )
                  row[ci] = '';
              });
            }
            replies.push({});
          } else if (r.repeatCell) {
            // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
            (book.formats ??= []).push(r.repeatCell);
            replies.push({});
          } else if (r.findReplace) {
            let n = 0;
            for (const sh of book.sheets) {
              if (r.findReplace.sheetId !== undefined && sh.sheetId !== r.findReplace.sheetId)
                continue;
              // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
              sh.rows = sh.rows.map((row: any[]) =>
                // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
                row.map((c: any) => {
                  const v = String(c ?? '');
                  if (!v.includes(r.findReplace.find)) return c;
                  n += v.split(r.findReplace.find).length - 1;
                  return v.split(r.findReplace.find).join(r.findReplace.replacement);
                }),
              );
            }
            replies.push({ findReplace: { occurrencesChanged: n } });
          } else if (r.sortRange || r.autoResizeDimensions) {
            replies.push({});
            // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
          } else return bad('unsupported request kind in fake');
        }
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 200, { replies });
      }
      if (rest === '/values:batchUpdate' && method === 'POST') {
        if (body?.valueInputOption !== 'USER_ENTERED' && body?.valueInputOption !== 'RAW')
          // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
          return bad('valueInputOption is required');
        for (const d of body.data ?? []) {
          const at = this.a1(book, d.range);
          // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
          if (!at) return bad(`Unable to parse range: ${d.range}`);
          this.writeCells(at.sheet, at.r0, at.c0, d.values);
        }
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 200, {
          totalUpdatedCells: (body.data ?? []).reduce(
            // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
            (n: number, d: any) => n + d.values.flat().length,
            0,
          ),
        });
      }
      const vm = rest.match(/^\/values\/([^:]+)(:append)?$/);
      if (vm) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const range = decodeURIComponent(vm[1]!);
        const at = this.a1(book, range);
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        if (!at) return bad(`Unable to parse range: ${range}`);
        const input = url.searchParams.get('valueInputOption');
        if (method === 'GET' && !vm[2]) {
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          const rows: any[][] = at.sheet.rows
            .slice(at.r0, at.r1 === undefined ? undefined : at.r1 + 1)
            // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
            .map((row: any[]) => row.slice(at.c0, at.c1 === undefined ? undefined : at.c1 + 1));
          while (
            rows.length &&
            // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
            // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
            rows[rows.length - 1]!.every((c: any) => c === '' || c === null || c === undefined)
          )
            rows.pop();
          // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
          return this.json(res, 200, {
            range,
            majorDimension: 'ROWS',
            values: rows.length ? rows : undefined,
          });
        }
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        if (input !== 'USER_ENTERED' && input !== 'RAW') return bad('valueInputOption is required');
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const values: any[][] = body?.values ?? [];
        if (method === 'PUT' && !vm[2]) {
          this.writeCells(at.sheet, at.r0, at.c0, values);
          const cols = Math.max(0, ...values.map((r) => r.length));
          // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
          return this.json(res, 200, {
            updatedRange: range,
            updatedRows: values.length,
            updatedColumns: cols,
            updatedCells: values.flat().length,
          });
        }
        if (method === 'POST' && vm[2]) {
          const start = at.sheet.rows.length;
          this.writeCells(at.sheet, start, at.c0, values);
          // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
          return this.json(res, 200, {
            tableRange: `${at.sheet.title}!A1`,
            updates: {
              updatedRange: `${at.sheet.title}!A${start + 1}`,
              updatedRows: values.length,
              updatedCells: values.flat().length,
            },
          });
        }
      }
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return bad(`no fake Sheets route for ${method} ${rest}`);
    }

    // ─── Slides v1 (a flat model: slides of elements {objectId, placeholder, text}, notes per slide) ───
    const pres = p.match(/^\/slides\/v1\/presentations\/([^/:]+)(:batchUpdate)?$/);
    if (pres) {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const deck = this.fixture.slides?.[decodeURIComponent(pres[1]!)];
      if (!deck)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 404, {
          error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' },
        });
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      if (!pres[2] && method === 'GET') return this.json(res, 200, this.presentationJson(deck));
      if (pres[2] && method === 'POST') {
        const required = body?.writeControl?.requiredRevisionId;
        if (required && required !== deck.revisionId)
          // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
          return this.json(res, 400, {
            error: {
              code: 400,
              message: 'The presentation was modified.',
              status: 'FAILED_PRECONDITION',
            },
          });
        const saved = structuredClone(deck.slides);
        const replies: unknown[] = [];
        try {
          for (const r of body?.requests ?? []) replies.push(this.applySlides(deck, r));
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        } catch (e: any) {
          deck.slides = saved;
          // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
          return this.json(res, 400, {
            error: { code: 400, message: String(e?.message ?? e), status: 'INVALID_ARGUMENT' },
          });
        }
        deck.revisionId = `srev-${++this.seq}`;
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 200, {
          replies,
          writeControl: { requiredRevisionId: deck.revisionId },
        });
      }
    }

    // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
    return this.json(res, 404, {
      error: { code: 404, message: `no fake route for ${method} ${p}`, status: 'NOT_FOUND' },
    });
  }

  /** True when this bearer was minted with drive.meet.readonly and not a broader Drive scope. */
  private meetScoped(bearer: string | undefined): boolean {
    const parts = (bearer ? (this.tokenScopes.get(bearer) ?? '') : '').split(/\s+/).filter(Boolean);
    const drive = 'https://www.googleapis.com/auth/drive';
    return (
      parts.includes('https://www.googleapis.com/auth/drive.meet.readonly') &&
      !parts.includes(drive) &&
      !parts.includes(`${drive}.readonly`) &&
      !parts.includes(`${drive}.file`)
    );
  }

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  private pageSlice(rows: any[], url: URL, cap = 0): { rows: any[]; nextPageToken?: string } {
    const requested = parseInt(url.searchParams.get('pageSize') ?? '100', 10);
    const pageSize = cap > 0 ? Math.min(requested, cap) : requested;
    const start = parseInt(url.searchParams.get('pageToken') ?? '0', 10);
    const from = Number.isFinite(start) && start > 0 ? start : 0;
    const page = rows.slice(from, from + pageSize);
    const next = from + page.length < rows.length ? String(from + page.length) : undefined;
    return { rows: page, ...(next ? { nextPageToken: next } : {}) };
  }

  /** Meet REST v2. A forced meetStatus applies only here, not to Drive. */
  private meetRoute(
    res: http.ServerResponse,
    method: string,
    p: string,
    url: URL,
    _bearer: string | undefined,
  ): void {
    if (method !== 'GET')
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 405, {
        error: { code: 405, message: 'method not allowed', status: 'UNIMPLEMENTED' },
      });
    if (this.meetStatus !== 200) {
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, this.meetStatus, {
        error: {
          code: this.meetStatus,
          message: 'Request had insufficient authentication scopes.',
          status: 'PERMISSION_DENIED',
        },
      });
    }
    const rest = p.slice('/meet/v2/'.length);
    if (rest === 'conferenceRecords') {
      let records = this.meetRecords;
      const filter = url.searchParams.get('filter') ?? '';
      const code = filter.match(/space\.meeting_code = "([^"]+)"/);
      if (code)
        records = records.filter((r) => this.meetSpaces.get(r.space)?.meetingCode === code[1]);
      const min = filter.match(/start_time>="([^"]+)"/);
      const max = filter.match(/start_time<="([^"]+)"/);
      if (min) records = records.filter((r) => (r.startTime ?? '') >= min[1]);
      if (max) records = records.filter((r) => (r.startTime ?? '') <= max[1]);
      const page = this.pageSlice(records, url);
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 200, {
        conferenceRecords: page.rows,
        ...(page.nextPageToken ? { nextPageToken: page.nextPageToken } : {}),
      });
    }
    const space = rest.match(/^spaces\/([A-Za-z0-9_-]+)$/);
    if (space) {
      const key = `spaces/${space[1]}`;
      const found = this.meetSpaces.get(key);
      if (!found)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 404, {
          error: { code: 404, message: 'Space not found.', status: 'NOT_FOUND' },
        });
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 200, {
        name: key,
        meetingCode: found.meetingCode ?? '',
        meetingUri: found.meetingUri ?? '',
      });
    }
    const entries = rest.match(
      /^(conferenceRecords\/[A-Za-z0-9_-]+\/transcripts\/[A-Za-z0-9_-]+)\/entries$/,
    );
    if (entries) {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const all = this.meetEntries.get(entries[1]!);
      if (!all)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 404, {
          error: {
            code: 404,
            message: 'Transcript entries are no longer available.',
            status: 'NOT_FOUND',
          },
        });
      const page = this.pageSlice(all, url, this.meetEntryPageCap);
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 200, {
        transcriptEntries: page.rows,
        ...(page.nextPageToken ? { nextPageToken: page.nextPageToken } : {}),
      });
    }
    const transcripts = rest.match(/^(conferenceRecords\/[A-Za-z0-9_-]+)\/transcripts$/);
    if (transcripts) {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const all = this.meetTranscripts.get(transcripts[1]!) ?? [];
      const page = this.pageSlice(all, url);
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 200, {
        transcripts: page.rows,
        ...(page.nextPageToken ? { nextPageToken: page.nextPageToken } : {}),
      });
    }
    const oneTranscript = rest.match(
      /^conferenceRecords\/[A-Za-z0-9_-]+\/transcripts\/[A-Za-z0-9_-]+$/,
    );
    if (oneTranscript) {
      const parent = rest.slice(0, rest.lastIndexOf('/transcripts/'));
      const found = (this.meetTranscripts.get(parent) ?? []).find((t) => t.name === rest);
      if (!found)
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return this.json(res, 404, {
          error: { code: 404, message: 'Transcript not found.', status: 'NOT_FOUND' },
        });
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 200, found);
    }
    const participants = rest.match(/^(conferenceRecords\/[A-Za-z0-9_-]+)\/participants$/);
    if (participants) {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const all = this.meetParticipants.get(participants[1]!) ?? [];
      const page = this.pageSlice(all, url);
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return this.json(res, 200, {
        participants: page.rows,
        ...(page.nextPageToken ? { nextPageToken: page.nextPageToken } : {}),
      });
    }
    // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
    return this.json(res, 404, {
      error: { code: 404, message: `no fake Meet route for ${rest}`, status: 'NOT_FOUND' },
    });
  }

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  private presentationJson(deck: any): any {
    const shape = (id: string, text: string, placeholder?: string) => ({
      objectId: id,
      shape: {
        ...(placeholder ? { placeholder: { type: placeholder } } : {}),
        ...(text ? { text: { textElements: [{ textRun: { content: `${text}\n` } }] } } : {}),
      },
    });
    return {
      revisionId: deck.revisionId,
      layouts: [{ objectId: 'lay-TITLE_AND_BODY', layoutProperties: { name: 'TITLE_AND_BODY' } }],
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      slides: deck.slides.map((sl: any) => ({
        objectId: sl.objectId,
        slideProperties: {
          layoutObjectId: `lay-${sl.layout}`,
          notesPage: {
            notesProperties: { speakerNotesObjectId: `${sl.objectId}_notes` },
            pageElements: [shape(`${sl.objectId}_notes`, sl.notes ?? '')],
          },
        },
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        pageElements: sl.elements.map((e: any) => shape(e.objectId, e.text, e.placeholder)),
      })),
    };
  }

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  private applySlides(deck: any, r: any): unknown {
    const findEl = (id: string) => {
      for (const sl of deck.slides) {
        if (`${sl.objectId}_notes` === id) return { notes: sl };
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const e = sl.elements.find((x: any) => x.objectId === id);
        if (e) return { el: e, slide: sl };
      }
      return null;
    };
    if (r.createSlide) {
      const c = r.createSlide;
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      if (deck.slides.some((x: any) => x.objectId === c.objectId))
        throw new Error('duplicate object id');
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      const elements = (c.placeholderIdMappings ?? []).map((m: any) => ({
        objectId: m.objectId,
        placeholder: m.layoutPlaceholder.type,
        text: '',
      }));
      const sl = {
        objectId: c.objectId,
        layout: c.slideLayoutReference?.predefinedLayout,
        elements,
        notes: '',
      };
      deck.slides.splice(c.insertionIndex ?? deck.slides.length, 0, sl);
      return { createSlide: { objectId: c.objectId } };
    }
    if (r.insertText) {
      const t = findEl(r.insertText.objectId);
      if (!t) throw new Error(`object ${r.insertText.objectId} not found`);
      if (t.notes) t.notes.notes = r.insertText.text + (t.notes.notes ?? '');
      else t.el.text = r.insertText.text + (t.el.text ?? '');
      return {};
    }
    if (r.deleteText) {
      const t = findEl(r.deleteText.objectId);
      if (!t) throw new Error('object not found');
      const cur = t.notes ? t.notes.notes : t.el.text;
      if (!cur) throw new Error('The object has no text.');
      if (t.notes) t.notes.notes = '';
      else t.el.text = '';
      return {};
    }
    if (r.deleteObject) {
      const id = r.deleteObject.objectId;
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      const i = deck.slides.findIndex((x: any) => x.objectId === id);
      if (i >= 0) {
        deck.slides.splice(i, 1);
        return {};
      }
      const t = findEl(id);
      if (!t?.slide) throw new Error('object not found');
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      t.slide.elements = t.slide.elements.filter((x: any) => x.objectId !== id);
      return {};
    }
    if (r.updateSlidesPosition) {
      const id = r.updateSlidesPosition.slideObjectIds[0];
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      const i = deck.slides.findIndex((x: any) => x.objectId === id);
      // Slides semantics: insertionIndex counts positions before the moved slide is taken out.
      const at = r.updateSlidesPosition.insertionIndex;
      const [sl] = deck.slides.splice(i, 1);
      deck.slides.splice(at > i ? at - 1 : at, 0, sl);
      return {};
    }
    if (r.duplicateObject) {
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      const i = deck.slides.findIndex((x: any) => x.objectId === r.duplicateObject.objectId);
      if (i < 0) throw new Error('object not found');
      const copy = structuredClone(deck.slides[i]);
      copy.objectId =
        r.duplicateObject.objectIds?.[copy.objectId] ?? `${copy.objectId}_dup${++this.seq}`;
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      copy.elements = copy.elements.map((e: any) => ({
        ...e,
        objectId: `${e.objectId}_dup${this.seq}`,
      }));
      deck.slides.splice(i + 1, 0, copy);
      return { duplicateObject: { objectId: copy.objectId } };
    }
    if (r.replaceAllText) {
      const find = r.replaceAllText.containsText.text;
      let n = 0;
      for (const sl of deck.slides) {
        if (r.replaceAllText.pageObjectIds && !r.replaceAllText.pageObjectIds.includes(sl.objectId))
          continue;
        for (const e of sl.elements) {
          if (!e.text?.includes(find)) continue;
          n += e.text.split(find).length - 1;
          e.text = e.text.split(find).join(r.replaceAllText.replaceText);
        }
      }
      return { replaceAllText: { occurrencesChanged: n } };
    }
    throw new Error(`unsupported Slides request in fake: ${Object.keys(r).join(',')}`);
  }

  /** Resolve an A1 range against a fake spreadsheet (0-based row/column offsets; open ends undefined). */
  private a1(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    book: any,
    range: string,
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ): { sheet: any; r0: number; c0: number; r1?: number; c1?: number } | null {
    let sheetName: string | undefined;
    let cells = range;
    const bang = range.lastIndexOf('!');
    if (bang >= 0) {
      sheetName = range
        .slice(0, bang)
        .replace(/^'(.*)'$/, '$1')
        .replace(/''/g, "'");
      cells = range.slice(bang + 1);
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    } else if (book.sheets.some((sh: any) => sh.title === range)) {
      sheetName = range;
      cells = '';
    }
    const sheet =
      sheetName === undefined
        ? book.sheets[0]
        : // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          book.sheets.find((sh: any) => sh.title === sheetName);
    if (!sheet) return null;
    if (!cells) return { sheet, r0: 0, c0: 0 };
    const c = cells.match(/^([A-Z]{0,3})(\d*)(?::([A-Z]{0,3})(\d*))?$/i);
    if (!c) return null;
    const col = (l: string) =>
      [...l.toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
    return {
      sheet,
      r0: c[2] ? Number(c[2]) - 1 : 0,
      c0: c[1] ? col(c[1]) : 0,
      r1: c[4] ? Number(c[4]) - 1 : undefined,
      c1: c[3] ? col(c[3]) : undefined,
    };
  }

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  private writeCells(sheet: any, r0: number, c0: number, values: any[][]): void {
    values.forEach((row, i) => {
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      const r = (sheet.rows[r0 + i] ??= []);
      for (let k = sheet.rows.length - 1; k >= 0; k--) sheet.rows[k] ??= [];
      row.forEach((v, j) => {
        for (let x = r.length; x < c0 + j; x++) r[x] = '';
        r[c0 + j] = v === null ? '' : String(v);
      });
    });
  }

  /** Apply a Drive `fields` selector (top-level names only) to a file object. */
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  private pick(f: any, fields: string | null): any {
    if (!fields) return { id: f.id, name: f.name, mimeType: f.mimeType, kind: 'drive#file' };
    const inner = fields.match(/files\(([^)]*)\)/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const names = (inner ? inner[1]! : fields)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const out: any = {};
    for (const n of names) if (f[n] !== undefined) out[n] = f[n];
    return out;
  }
}
