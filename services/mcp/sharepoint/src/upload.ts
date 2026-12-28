/**
 * Pure helpers for sharepoint_upload_file content handling.
 *
 * Binary uploads must pass file *bytes* as base64 — never a filesystem path.
 * OOXML Office files (.docx/.xlsx/.pptx) are ZIP packages; wrong decode or a
 * path string produces a tiny corrupt body that is not a valid zip.
 */
import { SafetyError } from './policy.js';

/** Standard base64 alphabet (plus optional padding). */
const BASE64_CHAR_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const BASE64_URL_CHAR_RE = /^[A-Za-z0-9_-]+={0,2}$/;

/** OOXML / Office Open XML package MIME types by extension. */
export const OOXML_CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.dotx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.template',
  '.xltx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.template',
  '.potx': 'application/vnd.openxmlformats-officedocument.presentationml.template',
};

/** ZIP local-file header magic (OOXML packages are ZIP). */
export const ZIP_LOCAL_HEADER = Buffer.from([0x50, 0x4b, 0x03, 0x04]); // PK\x03\x04
/** Empty ZIP / EOCD-only magic sometimes seen in minimal zips. */
export const ZIP_EMPTY_HEADER = Buffer.from([0x50, 0x4b, 0x05, 0x06]);

/**
 * Strip whitespace/newlines and normalize URL-safe base64 to standard.
 * Does not decode — only cleans the string form.
 */
export function normalizeBase64Input(raw: string): string {
  const stripped = String(raw ?? '').replace(/\s+/g, '');
  // URL-safe → standard
  return stripped.replace(/-/g, '+').replace(/_/g, '/');
}

/**
 * True when the input looks like a filesystem path rather than a base64
 * payload of file bytes.
 *
 * Important: real base64 often contains `/` and may include MIME newlines.
 * Path detection must NOT treat whitespace-wrapped base64 as a path.
 *
 * Heuristics (any match → path-like):
 * - absolute POSIX/Windows paths / home-relative ~/... / UNC / file://
 * - short relative paths with separators + file extension and low b64 density
 * - strings that still look like paths after whitespace strip and fail b64 alphabet
 */
export function looksLikeFilesystemPath(raw: string): boolean {
  const s = String(raw ?? '').trim();
  if (!s) return false;

  // Absolute / home / UNC / drive / file URL — check on the raw trimmed form
  // (paths are almost never MIME-wrapped base64 starting with these).
  if (s.startsWith('/') || s.startsWith('~/') || s.startsWith('~\\')) return true;
  if (/^[A-Za-z]:[\\/]/.test(s)) return true;
  if (s.startsWith('\\')) return true; // UNC
  if (/^file:\/\//i.test(s)) return true;

  // Work on whitespace-stripped form so MIME-wrapped base64 is not path-flagged
  // merely because it contains `/` and newlines.
  const cleaned = s.replace(/\s+/g, '');
  if (!cleaned) return false;

  // If cleaned is pure base64 alphabet (std or url-safe), it is NOT a path.
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return false;
  if (/^[A-Za-z0-9_-]+={0,2}$/.test(cleaned)) return false;

  const hasSep = cleaned.includes('/') || cleaned.includes('\\');
  if (!hasSep) return false;

  // Remaining: has path separators but is not pure base64 (e.g. tmp/out.docx).
  const b64Chars = (cleaned.match(/[A-Za-z0-9+/=_-]/g) || []).join('').length;
  const density = b64Chars / cleaned.length;

  // Explicit path-ish patterns with common file extensions
  if (/\.(docx|xlsx|pptx|pdf|png|jpg|jpeg|gif|zip|txt|csv|json|bin)$/i.test(cleaned)) {
    return true;
  }

  // Short multi-segment strings with separators and imperfect b64 density
  if (
    density < 0.98 &&
    cleaned.split(/[/\\]/).filter(Boolean).length >= 2 &&
    cleaned.length < 512
  ) {
    return true;
  }

  return false;
}

export function decodeContentBase64(raw: string): Buffer {
  const original = String(raw ?? '');
  if (!original.trim()) {
    throw new SafetyError('content_base64 is empty');
  }

  if (looksLikeFilesystemPath(original)) {
    throw new SafetyError('content_base64 must be file bytes base64-encoded, not a path');
  }

  const normalized = normalizeBase64Input(original);
  if (!normalized) {
    throw new SafetyError('content_base64 is empty after stripping whitespace');
  }

  // Pad to multiple of 4 if needed (some encoders omit padding)
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLen);

  if (!BASE64_CHAR_RE.test(padded) && !BASE64_URL_CHAR_RE.test(padded)) {
    // Re-check path after normalize failed alphabet — still surface path error
    // when original looked path-ish but slipped density checks.
    if (original.includes('/') || original.includes('\\')) {
      throw new SafetyError('content_base64 must be file bytes base64-encoded, not a path');
    }
    throw new SafetyError('content_base64 is not valid base64 (unexpected characters)');
  }

  let buf: Buffer;
  try {
    buf = Buffer.from(padded, 'base64');
  } catch {
    throw new SafetyError('content_base64 could not be decoded as base64');
  }

  // Node's Buffer.from(..., "base64") is lenient and may return empty/partial
  // for garbage. Reject empty decode of non-empty input.
  if (buf.byteLength === 0 && padded.replace(/=/g, '').length > 0) {
    throw new SafetyError('content_base64 decoded to empty bytes');
  }

  // If caller passed a short path-like string that happened to be valid base64
  // alphabet (e.g. "tmp/out.docx" is NOT valid b64 due to / and .), we're fine.
  // Extra guard: very short decoded payloads that round-trip to a path string
  // are handled by looksLikeFilesystemPath on the raw input already.

  return buf;
}

/**
 * Default Content-Type from filename when caller omits content_type.
 * OOXML extensions get the correct Office MIME so Graph does not transform.
 */
export function defaultContentTypeForName(name: string): string {
  const n = String(name ?? '')
    .trim()
    .toLowerCase();
  const dot = n.lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  const ext = n.slice(dot);
  return OOXML_CONTENT_TYPES[ext] ?? guessSimpleMime(ext);
}

function guessSimpleMime(ext: string): string {
  switch (ext) {
    case '.txt':
    case '.log':
    case '.md':
    case '.csv':
      return 'text/plain';
    case '.json':
      return 'application/json';
    case '.html':
    case '.htm':
      return 'text/html';
    case '.pdf':
      return 'application/pdf';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.gif':
      return 'image/gif';
    case '.zip':
      return 'application/zip';
    case '.xml':
      return 'application/xml';
    default:
      return 'application/octet-stream';
  }
}

/** True if buffer starts with ZIP local header or empty-zip EOCD. */
export function isZipMagic(buf: Buffer): boolean {
  if (!buf || buf.byteLength < 4) return false;
  if (buf.subarray(0, 4).equals(ZIP_LOCAL_HEADER)) return true;
  if (buf.subarray(0, 4).equals(ZIP_EMPTY_HEADER)) return true;
  return false;
}

/**
 * Extensions that MUST be ZIP/OOXML packages. Used for post-decode validation.
 */
export function isOoxmlFileName(name: string): boolean {
  const n = String(name ?? '')
    .trim()
    .toLowerCase();
  return (
    n.endsWith('.docx') ||
    n.endsWith('.xlsx') ||
    n.endsWith('.pptx') ||
    n.endsWith('.dotx') ||
    n.endsWith('.xltx') ||
    n.endsWith('.potx')
  );
}

/**
 * If name claims OOXML but bytes lack ZIP magic, refuse upload.
 * Prevents silent corruption (path string / utf8-mangled base64 → tiny non-zip).
 */
export function assertOoxmlMagicIfNeeded(name: string, content: Buffer): void {
  if (!isOoxmlFileName(name)) return;
  if (!isZipMagic(content)) {
    const head = content.subarray(0, Math.min(8, content.byteLength));
    const hex = Buffer.from(head).toString('hex');
    throw new SafetyError(
      `File name '${String(name).trim()}' requires a ZIP/OOXML package ` +
        `(magic PK\\x03\\x04), but decoded content starts with bytes ${hex || '(empty)'} ` +
        `(size=${content.byteLength}). ` +
        `Ensure content_base64 is file bytes base64-encoded, not a path or text.`,
    );
  }
}

export type ResolvedUploadContent = {
  content: Buffer;
  contentType: string;
  source: 'text' | 'base64';
};

/**
 * Resolve upload body from tool args.
 *
 * Preference: content_text when non-empty string; else content_base64.
 * (Matches historical tool contract: text preferred if both set.)
 *
 * Applies OOXML content-type defaults and optional magic check.
 */
export function resolveUploadContent(args: {
  name: string;
  content_text?: string | null;
  content_base64?: string | null;
  content_type?: string | null;
  /** When true (default), refuse .docx/.xlsx/.pptx without ZIP magic. */
  validateOoxmlMagic?: boolean;
}): ResolvedUploadContent {
  const name = String(args.name ?? '').trim();
  const text = args.content_text;
  const b64 = args.content_base64;

  let content: Buffer;
  let source: 'text' | 'base64';

  const textSet = text != null && String(text) !== '';
  const b64Set = b64 != null && String(b64) !== '';

  if (textSet) {
    // Guard: if text looks like a path and name is OOXML, almost certainly wrong.
    const t = String(text);
    if (isOoxmlFileName(name) && looksLikeFilesystemPath(t)) {
      throw new SafetyError(
        'content_text looks like a filesystem path; OOXML uploads require content_base64 of file bytes',
      );
    }
    content = Buffer.from(t, 'utf8');
    source = 'text';
  } else if (b64Set) {
    content = decodeContentBase64(String(b64));
    source = 'base64';
  } else {
    throw new SafetyError('Provide content_text or content_base64');
  }

  if (args.validateOoxmlMagic !== false) {
    assertOoxmlMagicIfNeeded(name, content);
  }

  const explicit = (args.content_type ?? '').trim();
  const contentType = explicit || defaultContentTypeForName(name);

  return { content, contentType, source };
}

/**
 * Decide whether sharepoint_download_file should return UTF-8 text vs base64.
 *
 * Critical: OOXML MIME types contain the substring "xml" (…wordprocessingml…)
 * but the body is a ZIP package. Treating them as text UTF-8-mangles deflate
 * streams (spoke report 94113386 — size preserved, zip testzip fails).
 */
export function isUtf8Ish(buf: Buffer, contentType: string): boolean {
  const ct = (contentType ?? '').toLowerCase();

  // Binary packages first — never text-decode.
  if (
    ct.includes('officedocument') ||
    ct.includes('openxmlformats') ||
    ct.includes('octet-stream') ||
    ct.includes('application/zip') ||
    ct.includes('application/pdf') ||
    ct.includes('application/vnd.ms-') ||
    ct.startsWith('image/') ||
    ct.startsWith('audio/') ||
    ct.startsWith('video/') ||
    ct.includes('application/protobuf') ||
    ct.includes('application/x-')
  ) {
    return false;
  }

  // ZIP / OOXML magic regardless of Content-Type mislabel.
  if (isZipMagic(buf) || (buf?.byteLength >= 4 && buf[0] === 0x50 && buf[1] === 0x4b)) {
    return false;
  }

  if (
    ct.startsWith('text/') ||
    ct.includes('json') ||
    // real XML documents (not OOXML zip) — checked after zip magic
    ct.includes('xml') ||
    ct.includes('javascript') ||
    ct.includes('csv')
  ) {
    return true;
  }

  // Heuristic: no NULs in first 8k and valid utf8 decode
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  if (sample.includes(0)) return false;
  try {
    const dec = new TextDecoder('utf-8', { fatal: true });
    dec.decode(sample);
    return true;
  } catch {
    return false;
  }
}
