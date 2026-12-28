// Typed refusals. Every error the API returns is {error, code[, details]} with one of these codes, so callers
// (the Control API, later the Akaunting wrapper) can branch on the code and never parse a message.

export const ERROR_CODES = Object.freeze([
  'invalid_request',
  'too_large',
  'unauthorized',
  'forbidden',
  'tenant_mismatch',
  'external_reference',
  'parse_error',
  'canvas_too_large',
  'busy',
  'timeout',
  'engine_unavailable',
  'not_found',
]);

export class RenderError extends Error {
  constructor(status, code, message, details) {
    super(message);
    if (!ERROR_CODES.includes(code)) throw new Error(`unknown render error code ${code}`);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const invalid = (message, details) =>
  new RenderError(400, 'invalid_request', message, details);
