/**
 * Shared request-body size checks for Pulse JSON routes.
 * Content-Length is checked first; the buffered body is checked again so a
 * missing or understated header cannot skip the cap. Over the limit is HTTP 413.
 */

export const BODY_LIMITS = Object.freeze({
  datasetQuery: 64 * 1024,
  datasetBatch: 128 * 1024,
  kioskBridge: 128 * 1024,
  dashboardPut: 512 * 1024,
  hubMutation: 64 * 1024,
});

export class RequestBodyTooLarge extends Error {
  status = 413;
  constructor(maxBytes: number) {
    super(`Request body exceeds ${maxBytes} bytes`);
    this.name = 'RequestBodyTooLarge';
  }
}

export function isRequestBodyTooLarge(err: unknown): err is RequestBodyTooLarge {
  return err instanceof RequestBodyTooLarge || (err as { status?: number } | null)?.status === 413;
}

function declaredLength(req: Request): number | null {
  const raw = req.headers.get('content-length');
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

/** Read the request body as text, refusing payloads over `maxBytes`. */
export async function readRequestTextLimited(req: Request, maxBytes: number): Promise<string> {
  const declared = declaredLength(req);
  if (declared != null && declared > maxBytes) {
    throw new RequestBodyTooLarge(maxBytes);
  }
  const buf = Buffer.from(await req.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    throw new RequestBodyTooLarge(maxBytes);
  }
  return buf.toString('utf8');
}

/** Parse a JSON body under `maxBytes`. Invalid JSON throws SyntaxError. */
export async function readJsonLimited(req: Request, maxBytes: number): Promise<unknown> {
  const text = await readRequestTextLimited(req, maxBytes);
  if (!text.trim()) return null;
  return JSON.parse(text) as unknown;
}

export function bodyTooLargeJson(maxBytes: number): { error: string } {
  return { error: `Request body exceeds ${maxBytes} bytes` };
}

/** Hub mutation helper: parse JSON under the hub default cap. */
export async function readHubMutationJson(
  req: Request,
  maxBytes = BODY_LIMITS.hubMutation,
): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 413 }> {
  try {
    return { ok: true, value: await readJsonLimited(req, maxBytes) };
  } catch (err) {
    if (isRequestBodyTooLarge(err)) return { ok: false, status: 413 };
    return { ok: false, status: 400 };
  }
}
