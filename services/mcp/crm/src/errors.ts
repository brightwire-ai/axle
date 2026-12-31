/**
 * Structured Twenty-error reshaping — SPIKE (Pydantic AI Feature Eval, card 01).
 *
 * Pydantic AI's headline "tool-arg validation + error fed back to the LLM to
 * self-correct" is ALREADY covered for mcp-crm's typed inputs by zod + the MCP
 * SDK (a bad `object`/`limit`/`id` is rejected with a structured JSON-RPC
 * validation error before the handler runs). The ONE place that escapes that is
 * the dynamic write payload `data: z.record(z.any())` on create/update — zod
 * can't validate it because the real shape is per-object and discovered at
 * runtime. When such a write is malformed, Twenty returns a 400. The client
 * keeps extracted field names for reshaping and does not copy the raw body
 * into the error message returned to the caller.
 *
 * This module reshapes those downstream Twenty errors into a compact, machine-
 * and LLM-friendly form that POINTS at the fix, so the model self-corrects
 * instead of blind-retrying:
 *   { error, status, object, hint, offendingFields?, knownFields? }
 *
 * Pure + dependency-free so it is trivially unit-testable and reversible.
 */

/** HTTP error from Twenty. Message carries status and tenant only. */
export class TwentyHttpError extends Error {
  readonly status: number;
  readonly slug: string;
  readonly offendingFields: string[];
  readonly unknownObject?: string;

  constructor(kind: string, status: number, slug: string, body: string) {
    super(`${kind} HTTP ${status} (${slug})`);
    this.name = 'TwentyHttpError';
    this.status = status;
    this.slug = slug;
    this.offendingFields = extractOffendingFields(body);
    const unknownObj = /object\s+["'`]?([A-Za-z0-9_]+)["'`]?\s+not found/i.exec(body);
    if (unknownObj?.[1]) this.unknownObject = unknownObj[1];
  }
}

export function twentyHttpError(
  status: number,
  slug: string,
  body: string,
  kind = 'Twenty',
): TwentyHttpError {
  return new TwentyHttpError(kind, status, slug, body);
}

export interface StructuredCrmError {
  error: string;
  status?: number;
  object?: string;
  /** Actionable next step for the caller/LLM. */
  hint?: string;
  /** Field names Twenty complained about, if we can extract them. */
  offendingFields?: string[];
  /** Valid field names for the object (when a schema hint is available). */
  knownFields?: string[];
}

/** Pull "Twenty HTTP <status> (<slug>)" and any trailing validation text. */
export function parseTwentyError(message: string): { status?: number; body: string } {
  const withBody = /Twenty(?: \w+)? HTTP (\d+)[^:]*:\s*([\s\S]*)$/.exec(message);
  if (withBody) {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    return { status: parseInt(withBody[1]!, 10), body: withBody[2]!.trim() };
  }
  const statusOnly = /Twenty(?: \w+)? HTTP (\d+) \([^)]+\)\s*$/.exec(message);
  if (statusOnly) {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    return { status: parseInt(statusOnly[1]!, 10), body: '' };
  }
  return { body: message };
}

/**
 * Best-effort extraction of offending field names from Twenty's 400 body.
 * Twenty error messages commonly look like:
 *   "Field \"foo\" does not exist"
 *   "property bar should not exist"
 *   "amount must be a number"
 * We scan for quoted/identified field tokens; this is heuristic, not exhaustive.
 */
export function extractOffendingFields(body: string): string[] {
  const out = new Set<string>();
  // Allow an optional run of quote/backslash chars (handles escaped JSON like
  // `\"foo\"` where the body is an unparsed JSON string).
  const Q = '["\'`\\\\]*';
  // Patterns derived from REAL Twenty 400 bodies (captured live 2026-06-29):
  //   Object person doesn't have any "emailz" field.
  //   Invalid object value 'Bob Smith' for field "name"
  //   property foo should not exist
  //   Field "foo" does not exist            (other MCP backends / future-proofing)
  const patterns = [
    new RegExp(`doesn't have any\\s+${Q}([A-Za-z0-9_]+)${Q}\\s+field`, 'gi'),
    new RegExp(`for field\\s+${Q}([A-Za-z0-9_]+)${Q}`, 'gi'),
    new RegExp(
      `[Ff]ield\\s+${Q}([A-Za-z0-9_]+)${Q}\\s+(?:does not exist|is not|unknown|invalid)`,
      'g',
    ),
    new RegExp(`property\\s+${Q}([A-Za-z0-9_]+)${Q}\\s+should not exist`, 'gi'),
    new RegExp(`${Q}([A-Za-z0-9_]+)${Q}\\s+(?:must|should|is required|is not allowed)`, 'g'),
    new RegExp(`unknown (?:field|property|argument)\\s+${Q}([A-Za-z0-9_]+)`, 'gi'),
  ];
  for (const re of patterns) {
    let mm: RegExpExecArray | null;
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    while ((mm = re.exec(body)) !== null) {
      if (mm[1]) out.add(mm[1]);
    }
  }
  return [...out];
}

export interface ReshapeOpts {
  object?: string;
  /** Valid field names for the object (from crm_list_objects), if known. */
  knownFields?: string[];
}

/**
 * Turn a raw thrown error into a StructuredCrmError. Non-Twenty errors (network,
 * timeout) pass through with a generic hint. Never throws.
 */
export function reshapeCrmError(e: unknown, opts: ReshapeOpts = {}): StructuredCrmError {
  if (e instanceof TwentyHttpError) {
    const out: StructuredCrmError = { error: e.message, status: e.status };
    if (opts.object) out.object = opts.object;
    if (e.status === 400 || e.status === 422) {
      if (e.unknownObject) {
        out.hint =
          `Unknown object '${e.unknownObject}'. Use crm_list_objects to get valid object plural ` +
          'names (e.g. people, companies, opportunities, notes, tasks). Do not retry unchanged.';
        return out;
      }
      if (e.offendingFields.length) out.offendingFields = e.offendingFields;
      if (opts.knownFields?.length) out.knownFields = opts.knownFields;
      out.hint =
        'The write payload was rejected. Check field NAMES and shapes against the object schema ' +
        '(use crm_list_objects). Notes/long text use bodyV2:{markdown:...}; currency uses amountMicros (integer); ' +
        'relations take a UUID id. Do not retry the same payload unchanged.';
    } else if (e.status === 404) {
      out.hint = 'Record or object not found. Verify the object plural name and the UUID.';
    } else if (e.status === 401 || e.status === 403) {
      out.hint =
        'Authorization/permission problem at the CRM. This is not fixable by changing the payload.';
    }
    return out;
  }

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const raw = (e as any)?.message ?? String(e);
  const { status, body } = parseTwentyError(raw);

  const out: StructuredCrmError = { error: body || raw };
  if (status) out.status = status;
  if (opts.object) out.object = opts.object;

  if (status === 400 || status === 422) {
    // Twenty: "object 'foo' not found. eg: companies" — wrong object, not field.
    const unknownObj = /object\s+["'`]?([A-Za-z0-9_]+)["'`]?\s+not found/i.exec(body);
    if (unknownObj) {
      out.hint =
        `Unknown object '${unknownObj[1]}'. Use crm_list_objects to get valid object plural ` +
        'names (e.g. people, companies, opportunities, notes, tasks). Do not retry unchanged.';
      return out;
    }
    const fields = extractOffendingFields(body);
    if (fields.length) out.offendingFields = fields;
    if (opts.knownFields?.length) out.knownFields = opts.knownFields;
    out.hint =
      'The write payload was rejected. Check field NAMES and shapes against the object schema ' +
      '(use crm_list_objects). Notes/long text use bodyV2:{markdown:...}; currency uses amountMicros (integer); ' +
      'relations take a UUID id. Do not retry the same payload unchanged.';
  } else if (status === 404) {
    out.hint = 'Record or object not found. Verify the object plural name and the UUID.';
  } else if (status === 401 || status === 403) {
    out.hint =
      'Authorization/permission problem at the CRM. This is not fixable by changing the payload.';
  } else if (!status) {
    out.hint =
      'Downstream CRM call failed before returning an HTTP status (network/timeout). A retry may help.';
  }
  return out;
}

/** Render a StructuredCrmError as the single-line JSON the MCP `err()` wraps. */
export function renderCrmError(s: StructuredCrmError): string {
  return JSON.stringify(s);
}
