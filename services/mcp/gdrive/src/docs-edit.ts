/**
 * In-place Google Docs editing for mcp-gdrive (spoke document capabilities, Casey 2026-10-08): read a document's
 * heading outline, find and replace (or delete) text, and replace, delete or insert a section by its heading.
 *
 * Index arithmetic stays server-side: the server reads the document, locates the section from the heading text
 * the caller gives, and sends one atomic batchUpdate guarded by writeControl.requiredRevisionId (the revision it
 * just read, or the one the caller passes), so a concurrent human edit makes Docs refuse the write instead of
 * the agent overwriting it (Workspace PRD F22). A section is a heading paragraph plus everything after it up to
 * the next heading of the same or a higher level (TITLE > HEADING_1 > ... > HEADING_6). Deleted text goes into
 * the document's version history (File > Version history), not to Trash.
 */

import { type DocsRequest, renderMarkdown } from './docs-markdown.js';
import {
  assertRendered,
  assertWithinAllowlist,
  batchUpdateReplies,
  createLinkReaderPermission,
  type DriveOptions,
  deletePermission,
  docsJson,
  GDOC_MIME,
  writeMarkdown,
} from './drive.js';
import { uploadStoredFile } from './files.js';
import { assertName, assertWriteText, SafetyError } from './policy.js';
import type { TenantCreds } from './tenants.js';

const HEADING_LEVEL: Record<string, number> = {
  TITLE: 0,
  HEADING_1: 1,
  HEADING_2: 2,
  HEADING_3: 3,
  HEADING_4: 4,
  HEADING_5: 5,
  HEADING_6: 6,
};

interface Block {
  start: number;
  end: number;
  /** Heading level, or null for body paragraphs, tables and other elements. */
  level: number | null;
  text: string;
}

interface DocModel {
  revisionId?: string;
  title?: string;
  blocks: Block[];
  /** The body's end index (exclusive); the final newline is at end - 1 and can never be deleted. */
  end: number;
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function paragraphText(p: any): string {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  return (p?.elements ?? []).map((e: any) => e.textRun?.content ?? '').join('');
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function model(doc: any): DocModel {
  const blocks: Block[] = [];
  let end = 1;
  for (const el of doc?.body?.content ?? []) {
    if (typeof el.startIndex !== 'number') continue; // the leading section break
    end = Math.max(end, el.endIndex ?? end);
    if (el.paragraph) {
      const named = el.paragraph.paragraphStyle?.namedStyleType as string | undefined;
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const level = named !== undefined && named in HEADING_LEVEL ? HEADING_LEVEL[named]! : null;
      blocks.push({
        start: el.startIndex,
        end: el.endIndex,
        level,
        text: paragraphText(el.paragraph).replace(/\n$/, ''),
      });
    } else {
      blocks.push({
        start: el.startIndex,
        end: el.endIndex,
        level: null,
        text: el.table ? '[table]' : '',
      });
    }
  }
  return { revisionId: doc?.revisionId, title: doc?.title, blocks, end };
}

async function loadDoc(creds: TenantCreds, docId: string, opts: DriveOptions) {
  const meta = await assertWithinAllowlist(creds, docId, opts);
  if (meta.mimeType !== GDOC_MIME)
    throw new SafetyError(
      `'${meta.id}' is not a Google Doc (${meta.mimeType}); Word files can be converted with gdrive_copy convertToGoogle=true`,
    );
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const doc = await docsJson<any>(
    creds,
    'GET',
    `/documents/${encodeURIComponent(meta.id)}`,
    undefined,
    opts,
  );
  return { meta, doc: model(doc) };
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

export async function docOutline(creds: TenantCreds, docId: string, opts: DriveOptions) {
  const { meta, doc } = await loadDoc(creds, docId, opts);
  const headings = doc.blocks
    .map((b, i) => ({ b, i }))
    .filter((x) => x.b.level !== null)
    .map(({ b, i }) => {
      const s = sectionOf(doc, i);
      return {
        level: b.level === 0 ? 'title' : `h${b.level}`,
        text: b.text,
        sectionChars: s.bodyEnd - s.bodyStart,
      };
    });
  return {
    id: meta.id,
    name: meta.name,
    webViewLink: meta.webViewLink,
    revisionId: doc.revisionId,
    headings,
    endIndex: doc.end,
  };
}

function sectionOf(
  doc: DocModel,
  i: number,
): { headingStart: number; bodyStart: number; bodyEnd: number; last: boolean } {
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const h = doc.blocks[i]!;
  let j = i + 1;
  while (
    j < doc.blocks.length &&
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    !(doc.blocks[j]!.level !== null && doc.blocks[j]!.level! <= h.level!)
  )
    j++;
  const last = j >= doc.blocks.length;
  return {
    headingStart: h.start,
    bodyStart: h.end,
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    bodyEnd: last ? doc.end : doc.blocks[j]!.start,
    last,
  };
}

function findHeading(doc: DocModel, heading: string, occurrence?: number): number {
  const want = norm(heading);
  if (!want)
    throw new SafetyError(
      'heading is required (the exact text of a heading; see gdrive_doc_outline)',
    );
  const hits = doc.blocks
    .map((b, i) => ({ b, i }))
    .filter((x) => x.b.level !== null && norm(x.b.text) === want);
  if (!hits.length)
    throw new SafetyError(
      `no heading '${heading.slice(0, 80)}' in the document; call gdrive_doc_outline for the exact headings`,
    );
  if (hits.length > 1 && occurrence === undefined)
    throw new SafetyError(
      `heading '${heading.slice(0, 80)}' appears ${hits.length} times; pass occurrence (1-based)`,
    );
  const n = occurrence ?? 1;
  if (!Number.isInteger(n) || n < 1 || n > hits.length)
    throw new SafetyError(`occurrence must be between 1 and ${hits.length}`);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  return hits[n - 1]!.i;
}

export type SectionAction = 'replace' | 'delete' | 'insert_after' | 'insert_before' | 'append_to';
const ACTIONS = new Set<SectionAction>([
  'replace',
  'delete',
  'insert_after',
  'insert_before',
  'append_to',
]);

/**
 * Edit one section, addressed by its heading:
 *   replace       keep the heading, replace everything under it with `text`
 *   delete        remove the heading and its section
 *   append_to     add `text` at the end of the section (before the next heading)
 *   insert_before add `text` (typically starting with its own heading) right before the heading
 *   insert_after  add `text` right after the whole section (before the next same-or-higher heading)
 */
export async function editSection(
  creds: TenantCreds,
  args: {
    docId: string;
    heading: string;
    action: string;
    text?: string;
    format?: string;
    occurrence?: number;
    revisionId?: string;
  },
  opts: DriveOptions,
) {
  const action = args.action as SectionAction;
  if (!ACTIONS.has(action))
    throw new SafetyError(
      'action must be replace, delete, append_to, insert_before or insert_after',
    );
  const needsText = action !== 'delete';
  const text = needsText ? assertWriteText(args.text, 'text', opts) : '';
  if (!needsText && args.text) throw new SafetyError('delete takes no text');
  const format = args.format ?? 'markdown';
  if (format !== 'markdown' && format !== 'plain')
    throw new SafetyError("format must be 'markdown' or 'plain'");

  const { meta, doc } = await loadDoc(creds, args.docId, opts);
  const guard = args.revisionId ?? doc.revisionId;
  const i = findHeading(doc, args.heading, args.occurrence);
  const s = sectionOf(doc, i);
  const base = {
    id: meta.id,
    name: meta.name,
    webViewLink: meta.webViewLink,
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    heading: doc.blocks[i]!.text,
    action,
  };

  // The body's final newline can never be deleted: a range that runs to the end stops one short of it.
  const clampEnd = (e: number) => (e >= doc.end ? doc.end - 1 : e);

  if (action === 'delete') {
    const from = s.headingStart;
    const to = clampEnd(s.bodyEnd);
    if (to <= from) throw new SafetyError('nothing to delete');
    const r = await batchUpdateReplies(
      creds,
      meta.id,
      [{ deleteContentRange: { range: { startIndex: from, endIndex: to } } }],
      opts,
      guard,
    );
    return { ...base, deletedChars: to - from, revisionId: r.revisionId };
  }

  // Where the new content goes, and what (if anything) is removed first.
  let deleteRange: { startIndex: number; endIndex: number } | null = null;
  let insertAt: number;
  let atDocEnd = false;
  if (action === 'replace') {
    const to = clampEnd(s.bodyEnd);
    if (to > s.bodyStart) deleteRange = { startIndex: s.bodyStart, endIndex: to };
    insertAt = s.bodyStart;
    atDocEnd = s.last && !deleteRange;
  } else if (action === 'insert_before') {
    insertAt = s.headingStart;
  } else {
    // append_to and insert_after both land at the end of the section; insert_after's text normally starts with
    // its own heading, which is what makes it a new section rather than more of this one.
    insertAt = s.bodyEnd;
    atDocEnd = s.last;
  }

  // Phase A (atomic, revision-guarded): delete the old body. Phase B: insert the new content.
  let revisionId = guard;
  if (deleteRange) {
    const r = await batchUpdateReplies(
      creds,
      meta.id,
      [{ deleteContentRange: { range: deleteRange } }],
      opts,
      guard,
    );
    revisionId = r.revisionId;
    // After the delete, a last section's body is reduced to the document's final (empty) paragraph at bodyStart.
  }
  // At the very end of the document the only legal insert point is the end of the last paragraph's text, or
  // the start of the final paragraph when it is empty (a fresh end, or what a replace of the last section leaves).
  const lastBlock = doc.blocks[doc.blocks.length - 1];
  let leadingNewline = false;
  let intoEmptyLast = false;
  if (deleteRange && s.last) {
    insertAt = s.bodyStart;
    intoEmptyLast = true;
  } else if (atDocEnd) {
    const lastEmpty = lastBlock ? lastBlock.end - lastBlock.start <= 1 : true;
    insertAt = lastEmpty && lastBlock ? lastBlock.start : doc.end - 1;
    leadingNewline = !lastEmpty;
    intoEmptyLast = lastEmpty;
  }
  const deletedChars = deleteRange ? deleteRange.endIndex - deleteRange.startIndex : 0;

  if (format === 'plain') {
    // Whole new paragraphs: after the last paragraph's text (leading newline), into the empty final paragraph
    // (its own newline ends the text), or before the paragraph at insertAt (trailing newline).
    const t = text.replace(/\n$/, '');
    const body = leadingNewline ? `\n${t}` : intoEmptyLast ? t : `${t}\n`;
    const first = insertAt + (leadingNewline ? 1 : 0);
    const requests: DocsRequest[] = [
      { insertText: { location: { index: insertAt }, text: body } },
      // Inserted paragraphs inherit the style of the paragraph they split (often a heading): reset them.
      {
        updateParagraphStyle: {
          range: { startIndex: first, endIndex: first + t.length },
          paragraphStyle: { namedStyleType: 'NORMAL_TEXT' },
          fields: 'namedStyleType',
        },
      },
    ];
    if (!t.length) requests.pop();
    const r = await batchUpdateReplies(creds, meta.id, requests, opts, revisionId);
    return { ...base, insertedChars: body.length, deletedChars, revisionId: r.revisionId };
  }
  const rendered = renderMarkdown(text, { insertAt, leadingNewline, append: true });
  if (!rendered.requests.length)
    throw new SafetyError('text renders to nothing (only blank lines)');
  assertRendered(rendered, opts);
  const written = await writeMarkdown(
    creds,
    meta.id,
    rendered,
    insertAt + (leadingNewline ? 1 : 0),
    opts,
    revisionId,
  );
  return { ...base, insertedChars: rendered.insertedChars, deletedChars, ...written };
}

/** Exact-substring find and replace across the document; an empty replacement deletes the matches. */
export async function replaceText(
  creds: TenantCreds,
  args: {
    docId: string;
    find: string;
    replace: string;
    matchCase?: boolean;
    expectedCount?: number;
    revisionId?: string;
  },
  opts: DriveOptions,
) {
  const find = typeof args.find === 'string' ? args.find : '';
  if (!find.trim()) throw new SafetyError('find is required (exact text to look for)');
  if (find.includes('\n'))
    throw new SafetyError(
      'find must be on one line (Docs matches within a paragraph); use gdrive_doc_section to rewrite larger blocks',
    );
  if (typeof args.replace !== 'string')
    throw new SafetyError("replace is required ('' deletes the matches)");
  if (args.replace.length > opts.maxWriteChars)
    throw new SafetyError(`replace exceeds GDRIVE_MAX_WRITE_CHARS (${opts.maxWriteChars})`);
  const matchCase = args.matchCase !== false;
  const { meta, doc } = await loadDoc(creds, args.docId, opts);
  if (args.expectedCount !== undefined) {
    const hay = doc.blocks.map((b) => b.text).join('\n');
    const count = countOccurrences(
      matchCase ? hay : hay.toLowerCase(),
      matchCase ? find : find.toLowerCase(),
    );
    if (count !== args.expectedCount) {
      throw new SafetyError(
        `replace refused: expected ${args.expectedCount} match(es) of the text but the document has ${count} (table cells are not counted); nothing was changed`,
      );
    }
  }
  const r = await batchUpdateReplies(
    creds,
    meta.id,
    [{ replaceAllText: { containsText: { text: find, matchCase }, replaceText: args.replace } }],
    opts,
    args.revisionId ?? doc.revisionId,
  );
  const changed = r.replies?.[0]?.replaceAllText?.occurrencesChanged ?? 0;
  return {
    id: meta.id,
    name: meta.name,
    webViewLink: meta.webViewLink,
    occurrencesChanged: changed,
    deleted: args.replace === '',
    revisionId: r.revisionId,
  };
}

function countOccurrences(hay: string, needle: string): number {
  let n = 0;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) n++;
  return n;
}

// ─── Inline images (fleet rendering P3-2) ────────────────────────────────────

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Insert a PNG directly below a heading of a Google Doc. The bytes are uploaded as a stored file
 * in the document's own folder (inside the allowlist), granted a transient link-only "anyone
 * with the link" reader permission on that PNG only — never on the document — so Docs'
 * insertInlineImage can serve the Drive URI, and inserted; the permission is deleted again on
 * every exit path, success or any error, so no public file is left behind (P3-1: Docs keeps the
 * inserted image after the permission is revoked). Requires the tenant's DEFAULT_SHARE_DOMAIN
 * as the operator's opt-in for transient link sharing; without it the tool fails closed before
 * any Drive write.
 */
export async function insertImage(
  creds: TenantCreds,
  args: {
    docId: string;
    heading: string;
    imageBase64: string;
    occurrence?: number;
    revisionId?: string;
  },
  opts: DriveOptions,
) {
  const b64 = typeof args.imageBase64 === 'string' ? args.imageBase64.replace(/\s+/g, '') : '';
  if (!b64) throw new SafetyError("imageBase64 is required (the PNG's bytes, base64)");
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(b64))
    throw new SafetyError('imageBase64 is not valid base64');
  const bytes = Buffer.from(b64, 'base64');
  if (!bytes.length) throw new SafetyError('imageBase64 is empty');
  if (bytes.length > MAX_IMAGE_BYTES)
    throw new SafetyError(
      `image is ${bytes.length} bytes, over the 2 MiB cap for gdrive_doc_insert_image`,
    );
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE))
    throw new SafetyError(
      'imageBase64 is not a PNG (only PNG images are inserted; anything else is refused before anything is written to Drive)',
    );
  const share = creds.defaultShare;
  if (!share) {
    throw new SafetyError(
      `this tenant has no DEFAULT_SHARE_DOMAIN (int--gdrive--${creds.slug}--DEFAULT_SHARE_DOMAIN); gdrive_doc_insert_image fails closed instead of widening who can read the image. Ask the hub operator to configure it.`,
    );
  }

  const { meta, doc } = await loadDoc(creds, args.docId, opts);
  const i = findHeading(doc, args.heading, args.occurrence);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const heading = doc.blocks[i]!;
  // Right below the heading. A paragraph's endIndex is exclusive and already includes its
  // trailing newline, so it is the first index of the following paragraph — where an inline
  // image sits on the next line. Do not subtract that newline. The body's final newline can
  // never be crossed: a heading that is the document's last paragraph inserts at the end of
  // its own text instead (the only legal index, end - 1).
  const insertAt = Math.min(heading.end, doc.end - 1);
  const name = assertName(`${meta.name.slice(0, 60)} - image.png`, 'name');

  let imageFileId: string | null = null;
  let permissionId: string | null = null;
  try {
    const uploaded = await uploadStoredFile(
      creds,
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      meta.parents?.[0] ?? creds.folderAllowlist[0]!,
      name,
      'image/png',
      bytes,
      opts,
    );
    imageFileId = uploaded.id;
    permissionId = await createLinkReaderPermission(creds, uploaded.id, opts);
    const uri = `https://drive.google.com/uc?id=${encodeURIComponent(uploaded.id)}&export=download`;
    const r = await batchUpdateReplies(
      creds,
      meta.id,
      [{ insertInlineImage: { location: { index: insertAt }, uri } }],
      opts,
      args.revisionId ?? doc.revisionId,
    );
    return {
      id: meta.id,
      name: meta.name,
      webViewLink: meta.webViewLink,
      heading: heading.text,
      imageFileId: uploaded.id,
      imageBytes: bytes.length,
      revisionId: r.revisionId,
    };
  } finally {
    // Every exit path: the transient permission never outlives the call.
    if (imageFileId && permissionId) await deletePermission(creds, imageFileId, permissionId, opts);
  }
}
