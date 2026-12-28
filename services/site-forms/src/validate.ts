/**
 * JSON body rules from the site-form plan (§4.3). Unknown keys are dropped.
 * Nothing here logs.
 */

const MAX_KEYS = 8;
const MAX_NAME = 200;
const MAX_EMAIL = 254;
const MAX_PHONE = 40;
const MAX_MESSAGE = 4000;

export interface SubmissionFields {
  name: string;
  email: string;
  message: string;
  phone?: string;
}

export type ParseResult =
  | { kind: 'honeypot' }
  | { kind: 'invalid'; reason: 'invalid-email' | 'invalid' }
  | { kind: 'ok'; value: SubmissionFields };

/** Drop C0 controls and DEL. Tabs, newlines, and carriage returns stay. */
function stripControls(s: string): string {
  let out = '';
  for (const ch of s) {
    const c = ch.charCodeAt(0);
    if (c === 0x7f || (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d)) continue;
    out += ch;
  }
  return out;
}

function textField(raw: unknown, max: number): string | null {
  if (typeof raw !== 'string') return null;
  const stripped = stripControls(raw);
  if (stripped.length > max) return null;
  return stripped;
}

/** One `@`, both sides non-empty, no whitespace. */
export function validEmail(email: string): boolean {
  if (email.length === 0 || email.length > MAX_EMAIL) return false;
  if (/\s/.test(email)) return false;
  const at = email.indexOf('@');
  if (at <= 0 || at !== email.lastIndexOf('@') || at === email.length - 1) return false;
  return true;
}

/** Digits plus `+-.()` and spaces, after control stripping. */
export function validPhone(phone: string): boolean {
  if (phone.length === 0 || phone.length > MAX_PHONE) return false;
  for (const ch of phone) {
    const c = ch.charCodeAt(0);
    const ok =
      (c >= 48 && c <= 57) ||
      ch === '+' ||
      ch === '-' ||
      ch === '.' ||
      ch === '(' ||
      ch === ')' ||
      ch === ' ';
    if (!ok) return false;
  }
  return true;
}

export function parseSubmission(body: unknown): ParseResult {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return { kind: 'invalid', reason: 'invalid' };
  const obj = body as Record<string, unknown>;
  if (Object.hasOwn(obj, 'company_website')) {
    const honeypot = obj.company_website;
    if (typeof honeypot === 'string' ? honeypot.length > 0 : honeypot !== null) {
      return { kind: 'honeypot' };
    }
  }
  if (Object.keys(obj).length > MAX_KEYS) return { kind: 'invalid', reason: 'invalid' };

  const name = textField(obj.name, MAX_NAME);
  const emailRaw = textField(obj.email, MAX_EMAIL);
  const message = textField(obj.message, MAX_MESSAGE);
  if (name === null || emailRaw === null || message === null)
    return { kind: 'invalid', reason: 'invalid' };
  const nameTrim = name.trim();
  const email = emailRaw.trim();
  const messageTrim = message.trim();
  if (!nameTrim || !email || !messageTrim) return { kind: 'invalid', reason: 'invalid' };
  if (!validEmail(email)) return { kind: 'invalid', reason: 'invalid-email' };

  let phone: string | undefined;
  if (obj.phone !== undefined && obj.phone !== null && obj.phone !== '') {
    const phoneRaw = textField(obj.phone, MAX_PHONE);
    if (phoneRaw === null) return { kind: 'invalid', reason: 'invalid' };
    const phoneTrim = phoneRaw.trim();
    if (phoneTrim.length > 0) {
      if (!validPhone(phoneTrim)) return { kind: 'invalid', reason: 'invalid' };
      phone = phoneTrim;
    }
  }

  return {
    kind: 'ok',
    value: { name: nameTrim, email, message: messageTrim, ...(phone ? { phone } : {}) },
  };
}
