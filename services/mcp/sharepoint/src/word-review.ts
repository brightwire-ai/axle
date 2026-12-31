/**
 * Read-only Word review preflight for a pinned SharePoint version pair.
 *
 * Reports existing revisions, unsupported package regions, and tagged content-control
 * anchors. It never writes a package, never accepts tracked changes, and never
 * regenerates a document. Unsupported packages return a structured report so the
 * caller can compare copies in desktop Word.
 */
import { createHash } from 'node:crypto';
import { listZipEntries, readZipMember } from './archive.js';
import { SafetyError } from './policy.js';
import {
  ALL_REVISION_TAGS,
  MAX_PACKAGE_ENTRIES,
  MAX_TOTAL_UNCOMPRESSED_BYTES,
  MAX_XML_PART_BYTES,
  UNSUPPORTED_REVISION_TAGS,
  UNSUPPORTED_W14_REVISION_TAGS,
} from './word-accept.js';

const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ZIP_LOCAL_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const WORD_PART_RE = /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/i;
const MACRO_RE = /(?:^|\/)(?:vbaproject\.bin|vbadata\.xml)$/i;
const SIGNATURE_RE = /(?:^|\/)_xmlsignatures\//i;
const EMBED_RE = /^word\/(?:embeddings|activex)\//i;
const SHA256_RE = /^[0-9a-f]{64}$/;
const START_TAG_RE = /<([A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*)\b([^>]*)\/?>/g;
const TAG_VAL_RE = /\b(?:[\w.-]+:)?val\s*=\s*(?:"([^"]*)"|'([^']*)')/;

export const DESKTOP_WORD_FALLBACK = 'Compare the copies in desktop Word.';

export type ReviewAnchor = {
  tag: string;
  part: string;
  occurrences: number;
};

export type ReviewSide = {
  sha256: string;
  size: number;
  status: 'ok' | 'unsupported';
  reasons: string[];
  revisions: {
    insertions: number;
    deletions: number;
    unsupported: string[];
  };
  unsupportedRegions: string[];
  editableAnchors: ReviewAnchor[];
};

export type WordReviewReport = {
  status: 'ok' | 'unsupported';
  desktopFallback: string | null;
  current: ReviewSide;
  pinned: ReviewSide;
};

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function assertSha256(value: string | undefined | null, field: string): string | undefined {
  if (value == null || value === '') return undefined;
  if (typeof value !== 'string' || !SHA256_RE.test(value.toLowerCase())) {
    throw new SafetyError(`${field} must be a 64-character hex SHA-256`);
  }
  return value.toLowerCase();
}

function attrVal(attrs: string): string | undefined {
  const m = TAG_VAL_RE.exec(attrs);
  if (!m) return undefined;
  return m[1] ?? m[2];
}

function scanWordXml(
  xml: string,
  part: string,
): {
  insertions: number;
  deletions: number;
  unsupported: string[];
  regions: string[];
  anchors: Map<string, number>;
} {
  const unsupported = new Set<string>();
  const regions = new Set<string>();
  const anchors = new Map<string, number>();
  let insertions = 0;
  let deletions = 0;
  START_TAG_RE.lastIndex = 0;
  for (let m = START_TAG_RE.exec(xml); m !== null; m = START_TAG_RE.exec(xml)) {
    const name = m[2] ?? '';
    if (name === 'ins') insertions += 1;
    else if (name === 'del') deletions += 1;
    if (UNSUPPORTED_REVISION_TAGS.has(name) || UNSUPPORTED_W14_REVISION_TAGS.has(name)) {
      unsupported.add(name);
    } else if (
      ALL_REVISION_TAGS.has(name) &&
      name !== 'ins' &&
      name !== 'del' &&
      name !== 'delText'
    ) {
      unsupported.add(name);
    }
    if (name === 'altChunk') regions.add(`${part}: altChunk`);
    if (name === 'object' || name === 'control') regions.add(`${part}: embedded object`);
    if (name === 'tag') {
      const tag = attrVal(m[3] ?? '');
      if (tag) anchors.set(tag, (anchors.get(tag) ?? 0) + 1);
    }
  }
  return {
    insertions,
    deletions,
    unsupported: [...unsupported].sort(),
    regions: [...regions].sort(),
    anchors,
  };
}

function isMacroOrUnsafe(name: string): string | null {
  const lower = name.toLowerCase();
  if (MACRO_RE.test(lower) || lower.endsWith('.docm') || lower.includes('vbaproject')) {
    return 'macros';
  }
  if (SIGNATURE_RE.test(lower)) return 'digital signature';
  if (EMBED_RE.test(lower)) return 'embedded object';
  if (lower === 'encryptedpackage' || lower === 'encryptioninfo') return 'encrypted';
  if (name.includes('..') || name.startsWith('/') || name.includes('\\')) return 'unsafe path';
  return null;
}

async function readMembers(bytes: Buffer): Promise<Map<string, Buffer>> {
  const reader = async (start: number, end: number) => bytes.subarray(start, end);
  const entries = await listZipEntries(reader, bytes.length);
  if (entries.length > MAX_PACKAGE_ENTRIES) {
    throw new SafetyError('Word package has too many parts');
  }
  const members = new Map<string, Buffer>();
  let total = 0;
  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const cap = entry.name.toLowerCase().endsWith('.xml')
      ? MAX_XML_PART_BYTES
      : MAX_TOTAL_UNCOMPRESSED_BYTES;
    const data = await readZipMember(reader, bytes.length, entry, cap);
    total += data.length;
    if (total > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new SafetyError('Word package exceeds the uncompressed size cap');
    }
    members.set(entry.name, data);
  }
  return members;
}

function emptySide(bytes: Buffer, reasons: string[]): ReviewSide {
  return {
    sha256: sha256Hex(bytes),
    size: bytes.length,
    status: 'unsupported',
    reasons,
    revisions: { insertions: 0, deletions: 0, unsupported: [] },
    unsupportedRegions: reasons,
    editableAnchors: [],
  };
}

/** Inspect one Word package without mutating it. */
export async function inspectWordReviewPackage(bytes: Buffer): Promise<ReviewSide> {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(OLE2_MAGIC)) {
    return emptySide(bytes, ['encrypted or OLE package']);
  }
  if (bytes.length < 4 || !bytes.subarray(0, 4).equals(ZIP_LOCAL_MAGIC)) {
    return emptySide(bytes, ['not a Word package']);
  }

  let members: Map<string, Buffer>;
  try {
    members = await readMembers(bytes);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return emptySide(bytes, [`unreadable package: ${detail}`]);
  }

  const reasons: string[] = [];
  const regions: string[] = [];
  for (const name of members.keys()) {
    const unsafe = isMacroOrUnsafe(name);
    if (unsafe) {
      reasons.push(unsafe);
      regions.push(`${name}: ${unsafe}`);
    }
  }

  const contentTypes = [...members.entries()].find(
    ([name]) => name.toLowerCase() === '[content_types].xml',
  );
  if (contentTypes) {
    const xml = contentTypes[1].toString('utf8');
    if (/macroenabled|vbaproject/i.test(xml)) {
      reasons.push('macros');
      regions.push('[Content_Types].xml: macros');
    }
  }

  const document = [...members.entries()].find(
    ([name]) => name.toLowerCase() === 'word/document.xml',
  );
  if (!document) {
    reasons.push('missing word/document.xml');
  }

  let insertions = 0;
  let deletions = 0;
  const unsupported = new Set<string>();
  const anchors = new Map<string, { part: string; occurrences: number }>();

  for (const [name, data] of members) {
    if (!WORD_PART_RE.test(name)) continue;
    const xml = data.toString('utf8');
    const scan = scanWordXml(xml, name);
    insertions += scan.insertions;
    deletions += scan.deletions;
    for (const tag of scan.unsupported) unsupported.add(tag);
    for (const region of scan.regions) regions.push(region);
    for (const [tag, count] of scan.anchors) {
      const prev = anchors.get(tag);
      if (prev) prev.occurrences += count;
      else anchors.set(tag, { part: name, occurrences: count });
    }
  }

  if (unsupported.size > 0) {
    reasons.push('unsupported revisions');
    for (const tag of [...unsupported].sort()) regions.push(`revision:${tag}`);
  }

  const uniqueReasons = [...new Set(reasons)].sort();
  const status = uniqueReasons.length > 0 ? 'unsupported' : 'ok';
  return {
    sha256: sha256Hex(bytes),
    size: bytes.length,
    status,
    reasons: uniqueReasons,
    revisions: {
      insertions,
      deletions,
      unsupported: [...unsupported].sort(),
    },
    unsupportedRegions: [...new Set(regions)].sort(),
    editableAnchors: [...anchors.entries()]
      .map(([tag, info]) => ({ tag, part: info.part, occurrences: info.occurrences }))
      .sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0)),
  };
}

/** Compare the current item bytes with a pinned historical version. */
export async function reviewPinnedWordPair(
  current: Buffer,
  pinned: Buffer,
): Promise<WordReviewReport> {
  const currentSide = await inspectWordReviewPackage(current);
  const pinnedSide = await inspectWordReviewPackage(pinned);
  const unsupported = currentSide.status === 'unsupported' || pinnedSide.status === 'unsupported';
  return {
    status: unsupported ? 'unsupported' : 'ok',
    desktopFallback: unsupported ? DESKTOP_WORD_FALLBACK : null,
    current: currentSide,
    pinned: pinnedSide,
  };
}
