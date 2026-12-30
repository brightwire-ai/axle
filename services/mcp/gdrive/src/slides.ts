/**
 * Google Slides for mcp-gdrive (spoke document capabilities, Casey 2026-10-08; reverses the GW09 "Slides no"
 * of 2026-09-27): create a presentation, read every slide's text and speaker notes, and edit it.
 *
 * Same server, identity and folder allowlist as Drive, Docs and Sheets: the presentation must resolve inside the
 * tenant's FOLDER_ALLOWLIST before any Slides call, and new presentations are created through Drive in an
 * allowlisted folder. The Slides API accepts the default Drive scope, so no new domain-wide delegation grant is
 * needed. Edits go in one batchUpdate guarded by writeControl.requiredRevisionId (the revision just read), so a
 * concurrent human edit makes Slides refuse the change instead of overwriting it. Deleted slides come back from
 * the presentation's version history, not from Trash. The writes kill switch is checked by the server.
 */
import {
  applyDefaultShare,
  assertFolder,
  assertWithinAllowlist,
  createLinkReaderPermission,
  type DriveFile,
  type DriveOptions,
  deletePermission,
  driveJson,
  GSLIDES_MIME,
  googleFetch,
  listPermissions,
  withDefaultShare,
} from './drive.js';
import { uploadStoredFile } from './files.js';
import { GoogleApiError } from './google-auth.js';
import { assertName, SafetyError } from './policy.js';
import type { TenantCreds } from './tenants.js';

const LAYOUTS: Record<string, { title?: string; body?: string }> = {
  TITLE: { title: 'CENTERED_TITLE', body: 'SUBTITLE' },
  TITLE_AND_BODY: { title: 'TITLE', body: 'BODY' },
  TITLE_AND_TWO_COLUMNS: { title: 'TITLE', body: 'BODY' },
  SECTION_HEADER: { title: 'TITLE' },
  TITLE_ONLY: { title: 'TITLE' },
  ONE_COLUMN_TEXT: { title: 'TITLE', body: 'BODY' },
  MAIN_POINT: { title: 'TITLE' },
  BIG_NUMBER: { title: 'TITLE', body: 'BODY' },
  CAPTION_ONLY: { body: 'BODY' },
  BLANK: {},
};
const MAX_TEXT = 20_000;
const MAX_SLIDES = 100;

async function slidesJson<T>(
  creds: TenantCreds,
  method: 'GET' | 'POST',
  path: string,
  body: unknown,
  opts: DriveOptions,
): Promise<T> {
  const url = `${opts.slidesApiBase}${path}`;
  const res = await googleFetch(
    creds,
    `Slides ${method} ${path.replace(/\/presentations\/[A-Za-z0-9_-]{6,}/, '/presentations/<id>')}`,
    url,
    {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    },
    opts,
  );
  return (await res.json()) as T;
}

async function assertPresentation(creds: TenantCreds, id: string, opts: DriveOptions) {
  const meta = await assertWithinAllowlist(creds, id, opts);
  if (meta.mimeType !== GSLIDES_MIME) {
    throw new SafetyError(
      `'${meta.id}' is not Google Slides (${meta.mimeType})${/presentationml/.test(meta.mimeType) ? '; convert the PowerPoint file with gdrive_copy convertToGoogle=true first' : ''}`,
    );
  }
  return meta;
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function shapeText(shape: any): string {
  return (
    (shape?.text?.textElements ?? [])
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      .map((t: any) => t.textRun?.content ?? '')
      .join('')
      .replace(/\n$/, '')
  );
}

interface SlideView {
  slideId: string;
  index: number;
  layout?: string;
  elements: { objectId: string; placeholder?: string; kind: string; text?: string }[];
  notes?: string;
  notesObjectId?: string;
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function view(p: any): SlideView[] {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  return (p?.slides ?? []).map((s: any, index: number) => {
    const notesId = s.slideProperties?.notesPage?.notesProperties?.speakerNotesObjectId;
    const notesShape = (s.slideProperties?.notesPage?.pageElements ?? []).find(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      (e: any) => e.objectId === notesId,
    );
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const elements = (s.pageElements ?? []).map((e: any) => {
      const kind = e.shape
        ? 'shape'
        : e.image
          ? 'image'
          : e.table
            ? 'table'
            : e.line
              ? 'line'
              : e.video
                ? 'video'
                : e.sheetsChart
                  ? 'chart'
                  : e.elementGroup
                    ? 'group'
                    : 'other';
      const out: SlideView['elements'][number] = { objectId: e.objectId, kind };
      if (e.shape?.placeholder?.type) out.placeholder = e.shape.placeholder.type;
      if (e.shape) out.text = shapeText(e.shape);
      return out;
    });
    const v: SlideView = { slideId: s.objectId, index, elements };
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const layout = p?.layouts?.find((l: any) => l.objectId === s.slideProperties?.layoutObjectId)
      ?.layoutProperties?.name;
    if (layout) v.layout = layout;
    if (notesId) {
      v.notesObjectId = notesId;
      v.notes = notesShape ? shapeText(notesShape.shape) : '';
    }
    return v;
  });
}

async function getPresentation(creds: TenantCreds, id: string, opts: DriveOptions) {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  return slidesJson<any>(creds, 'GET', `/presentations/${encodeURIComponent(id)}`, undefined, opts);
}

export async function slidesRead(creds: TenantCreds, presentationId: string, opts: DriveOptions) {
  const meta = await assertPresentation(creds, presentationId, opts);
  const p = await getPresentation(creds, meta.id, opts);
  let slides = view(p);
  let chars = 0;
  let truncated = false;
  slides = slides.filter((s) => {
    const n = s.elements.reduce((a, e) => a + (e.text?.length ?? 0), 0) + (s.notes?.length ?? 0);
    if (chars + n > opts.maxDocChars) {
      truncated = true;
      return false;
    }
    chars += n;
    return true;
  });
  return {
    id: meta.id,
    name: meta.name,
    webViewLink: meta.webViewLink,
    revisionId: p.revisionId,
    slideCount: (p.slides ?? []).length,
    slides,
    truncated,
  };
}

function text(raw: unknown, field: string): string {
  if (typeof raw !== 'string') throw new SafetyError(`${field} must be text`);
  if (raw.length > MAX_TEXT)
    throw new SafetyError(`${field} is longer than ${MAX_TEXT} characters`);
  return raw;
}

let seq = 0;
function newId(prefix: string): string {
  return `axle_${prefix}_${Date.now().toString(36)}_${(++seq).toString(36)}`;
}

/** createSlide + fill title/body placeholders; returns requests and the new slide's id. */
function addSlideRequests(
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  raw: any,
  field: string,
  insertionIndex?: number,
): { requests: unknown[]; slideId: string; notes?: string } {
  const layout = String(raw?.layout ?? 'TITLE_AND_BODY').toUpperCase();
  const map = LAYOUTS[layout];
  if (!map)
    throw new SafetyError(`${field}.layout must be one of ${Object.keys(LAYOUTS).join(', ')}`);
  const slideId = newId('slide');
  const mappings: unknown[] = [];
  const fills: unknown[] = [];
  for (const part of ['title', 'body'] as const) {
    const value = raw?.[part];
    if (value === undefined || value === '') continue;
    const ph = map[part];
    if (!ph) throw new SafetyError(`${field}: layout ${layout} has no ${part} placeholder`);
    const objectId = newId(part);
    mappings.push({ layoutPlaceholder: { type: ph, index: 0 }, objectId });
    fills.push({
      insertText: { objectId, insertionIndex: 0, text: text(value, `${field}.${part}`) },
    });
  }
  const create: Record<string, unknown> = {
    objectId: slideId,
    slideLayoutReference: { predefinedLayout: layout },
  };
  if (mappings.length) create.placeholderIdMappings = mappings;
  if (insertionIndex !== undefined) create.insertionIndex = insertionIndex;
  return {
    requests: [{ createSlide: create }, ...fills],
    slideId,
    notes: raw?.notes === undefined ? undefined : text(raw.notes, `${field}.notes`),
  };
}

function notesRequests(notesObjectId: string, current: string, value: string): unknown[] {
  const out: unknown[] = [];
  if (current.length)
    out.push({ deleteText: { objectId: notesObjectId, textRange: { type: 'ALL' } } });
  if (value.length)
    out.push({ insertText: { objectId: notesObjectId, insertionIndex: 0, text: value } });
  return out;
}

/** Second pass for speaker notes on new slides: their notes shape ids exist only after the slides do. */
async function fillNotes(
  creds: TenantCreds,
  id: string,
  pending: { slideId: string; notes: string }[],
  opts: DriveOptions,
) {
  if (!pending.length) return undefined;
  const p = await getPresentation(creds, id, opts);
  const slides = view(p);
  const requests: unknown[] = [];
  for (const n of pending) {
    const s = slides.find((x) => x.slideId === n.slideId);
    if (s?.notesObjectId) requests.push(...notesRequests(s.notesObjectId, s.notes ?? '', n.notes));
  }
  if (!requests.length) return p.revisionId as string | undefined;
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const r = await slidesJson<any>(
    creds,
    'POST',
    `/presentations/${encodeURIComponent(id)}:batchUpdate`,
    { requests, writeControl: { requiredRevisionId: p.revisionId } },
    opts,
  );
  return r.writeControl?.requiredRevisionId as string | undefined;
}

export async function slidesCreate(
  creds: TenantCreds,
  args: { folderId: string; title: string; slides?: unknown },
  opts: DriveOptions,
) {
  const title = assertName(args.title, 'title');
  const specs = args.slides === undefined ? [] : args.slides;
  if (!Array.isArray(specs))
    throw new SafetyError('slides must be a list of {layout, title, body, notes}');
  if (specs.length > MAX_SLIDES) throw new SafetyError(`at most ${MAX_SLIDES} slides per call`);
  const built = specs.map((s, i) => addSlideRequests(s, `slides[${i}]`));
  const folder = await assertFolder(creds, args.folderId, opts, 'folderId');
  const created = await driveJson<DriveFile>(
    creds,
    'POST',
    '/files',
    { fields: 'id,name,mimeType,parents,webViewLink' },
    { name: title, mimeType: GSLIDES_MIME, parents: [folder.id] },
    opts,
  );
  let revisionId: string | undefined;
  if (built.length) {
    // A new presentation starts with one empty title slide; the requested slides replace it.
    const p = await getPresentation(creds, created.id, opts);
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const initial = (p.slides ?? []).map((s: any) => s.objectId as string);
    const requests = [
      ...built.flatMap((b) => b.requests),
      ...initial.map((objectId: string) => ({ deleteObject: { objectId } })),
    ];
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const r = await slidesJson<any>(
      creds,
      'POST',
      `/presentations/${encodeURIComponent(created.id)}:batchUpdate`,
      { requests },
      opts,
    );
    revisionId = r.writeControl?.requiredRevisionId;
    revisionId =
      (await fillNotes(
        creds,
        created.id,
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        built.filter((b) => b.notes).map((b) => ({ slideId: b.slideId, notes: b.notes! })),
        opts,
      )) ?? revisionId;
  }
  const share = await applyDefaultShare(creds, created.id, opts);
  return withDefaultShare(
    {
      id: created.id,
      name: created.name,
      folderId: folder.id,
      webViewLink: created.webViewLink,
      slides: built.length || 1,
      revisionId,
    },
    share,
  );
}

/**
 * Operations, applied in order in one atomic batchUpdate:
 *   add_slide {layout, title, body, notes, at}   delete_slide {slideId}   move_slide {slideId, to}
 *   duplicate_slide {slideId}   replace_text {find, replace, matchCase, slideIds}   set_text {objectId, text}
 *   set_notes {slideId, text}   delete_element {objectId}
 * Positions are 1-based. Slide and element ids come from gdrive_slides_read.
 */
export async function slidesUpdate(
  creds: TenantCreds,
  args: { presentationId: string; operations: unknown; revisionId?: string },
  opts: DriveOptions,
) {
  const ops = args.operations;
  if (!Array.isArray(ops) || !ops.length)
    throw new SafetyError('operations must be a non-empty list');
  if (ops.length > opts.maxOperations)
    throw new SafetyError(
      `at most ${opts.maxOperations} operations per call (GDRIVE_MAX_OPERATIONS)`,
    );
  const meta = await assertPresentation(creds, args.presentationId, opts);
  const p = await getPresentation(creds, meta.id, opts);
  const slides = view(p);
  const slideIds = new Set(slides.map((s) => s.slideId));
  const elements = new Map<string, { text?: string; slideId: string }>();
  for (const s of slides)
    for (const e of s.elements) elements.set(e.objectId, { text: e.text, slideId: s.slideId });
  const deleted = new Set<string>();
  // The slide order as the batch proceeds: positions in later operations refer to it, and Slides reads a move's
  // insertionIndex against the order before that move.
  const order = slides.map((s) => s.slideId);
  let remaining = slides.length;
  const requests: unknown[] = [];
  const applied: string[] = [];
  const pendingNotes: { slideId: string; notes: string }[] = [];
  const knownSlide = (raw: unknown, field: string) => {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!slideIds.has(id) || deleted.has(id))
      throw new SafetyError(
        `${field}: no slide '${id.slice(0, 60)}' (ids come from gdrive_slides_read)`,
      );
    return id;
  };
  const position = (raw: unknown, field: string, max: number) => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > max)
      throw new SafetyError(`${field} must be a slide position from 1 to ${max}`);
    return n - 1;
  };
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ops.forEach((raw: any, i: number) => {
    const f = (k: string) => `operations[${i}].${k}`;
    const op = String(raw?.op ?? '');
    switch (op) {
      case 'add_slide': {
        const at = raw.at === undefined ? undefined : position(raw.at, f('at'), remaining + 1);
        const b = addSlideRequests(raw, `operations[${i}]`, at);
        requests.push(...b.requests);
        order.splice(at ?? order.length, 0, b.slideId);
        if (b.notes) pendingNotes.push({ slideId: b.slideId, notes: b.notes });
        remaining++;
        applied.push(`add slide (${raw.layout ?? 'TITLE_AND_BODY'})`);
        break;
      }
      case 'delete_slide': {
        const id = knownSlide(raw.slideId, f('slideId'));
        if (remaining <= 1)
          throw new SafetyError(
            'delete_slide refused: a presentation keeps at least one slide (trash the whole file with gdrive_trash instead)',
          );
        requests.push({ deleteObject: { objectId: id } });
        deleted.add(id);
        order.splice(order.indexOf(id), 1);
        remaining--;
        applied.push(`delete slide ${id}`);
        break;
      }
      case 'move_slide': {
        const id = knownSlide(raw.slideId, f('slideId'));
        const to = position(raw.to, f('to'), remaining);
        const from = order.indexOf(id);
        // `to` is the final position. Slides counts insertionIndex before the slide leaves its place, so a move
        // further down the deck needs one more (live canary 2026-10-08: "to: 3" landed at 2).
        requests.push({
          updateSlidesPosition: { slideObjectIds: [id], insertionIndex: to > from ? to + 1 : to },
        });
        order.splice(from, 1);
        order.splice(to, 0, id);
        applied.push(`move slide ${id} to ${raw.to}`);
        break;
      }
      case 'duplicate_slide': {
        const id = knownSlide(raw.slideId, f('slideId'));
        // The duplicate's id is chosen here so later operations and the order can name it.
        const copyId = newId('dup');
        requests.push({ duplicateObject: { objectId: id, objectIds: { [id]: copyId } } });
        order.splice(order.indexOf(id) + 1, 0, copyId);
        slideIds.add(copyId);
        remaining++;
        applied.push(`duplicate slide ${id}`);
        break;
      }
      case 'replace_text': {
        const find = typeof raw.find === 'string' ? raw.find : '';
        if (!find.trim()) throw new SafetyError(`${f('find')} is required`);
        const replacement = text(raw.replace, f('replace'));
        const pages =
          raw.slideIds === undefined
            ? undefined
            : (Array.isArray(raw.slideIds) ? raw.slideIds : [raw.slideIds]).map((x: unknown) =>
                knownSlide(x, f('slideIds')),
              );
        requests.push({
          replaceAllText: {
            containsText: { text: find, matchCase: raw.matchCase !== false },
            replaceText: replacement,
            ...(pages ? { pageObjectIds: pages } : {}),
          },
        });
        applied.push(`replace '${find.slice(0, 40)}'`);
        break;
      }
      case 'set_text': {
        const id = typeof raw.objectId === 'string' ? raw.objectId.trim() : '';
        const el = elements.get(id);
        if (!el || el.text === undefined || deleted.has(el.slideId))
          throw new SafetyError(
            `${f('objectId')}: no text box '${id.slice(0, 60)}' (ids come from gdrive_slides_read)`,
          );
        const value = text(raw.text, f('text'));
        if (el.text.length)
          requests.push({ deleteText: { objectId: id, textRange: { type: 'ALL' } } });
        if (value.length)
          requests.push({ insertText: { objectId: id, insertionIndex: 0, text: value } });
        el.text = value;
        applied.push(`set text ${id}`);
        break;
      }
      case 'set_notes': {
        const id = knownSlide(raw.slideId, f('slideId'));
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const s = slides.find((x) => x.slideId === id)!;
        if (!s.notesObjectId)
          throw new SafetyError(`${f('slideId')}: this slide has no speaker notes box`);
        const value = text(raw.text, f('text'));
        requests.push(...notesRequests(s.notesObjectId, s.notes ?? '', value));
        s.notes = value;
        applied.push(`set notes ${id}`);
        break;
      }
      case 'delete_element': {
        const id = typeof raw.objectId === 'string' ? raw.objectId.trim() : '';
        const el = elements.get(id);
        if (!el || deleted.has(el.slideId) || deleted.has(id))
          throw new SafetyError(
            `${f('objectId')}: no element '${id.slice(0, 60)}' (ids come from gdrive_slides_read)`,
          );
        requests.push({ deleteObject: { objectId: id } });
        deleted.add(id);
        applied.push(`delete element ${id}`);
        break;
      }
      default:
        throw new SafetyError(
          `operations[${i}].op '${op.slice(0, 40)}' is not one of add_slide, delete_slide, move_slide, duplicate_slide, replace_text, set_text, set_notes, delete_element`,
        );
    }
  });
  if (!requests.length) throw new SafetyError('the operations change nothing');
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const r = await slidesJson<any>(
    creds,
    'POST',
    `/presentations/${encodeURIComponent(meta.id)}:batchUpdate`,
    { requests, writeControl: { requiredRevisionId: args.revisionId ?? p.revisionId } },
    opts,
  );
  let revisionId: string | undefined = r.writeControl?.requiredRevisionId;
  revisionId = (await fillNotes(creds, meta.id, pendingNotes, opts)) ?? revisionId;
  const changed = (r.replies ?? [])
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    .map((x: any) => x?.replaceAllText?.occurrencesChanged)
    .filter((n: unknown) => typeof n === 'number');
  return {
    id: meta.id,
    name: meta.name,
    webViewLink: meta.webViewLink,
    applied,
    revisionId,
    ...(changed.length
      ? { occurrencesChanged: changed.reduce((a: number, b: number) => a + b, 0) }
      : {}),
    note: 'Applied as one atomic change; File > Version history in Slides restores an earlier state.',
  };
}

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Standard 16:9 Google Slides page is 720pt x 405pt (10in x 5.625in).
const DEFAULT_IMAGE_WIDTH_PT = 540;
const DEFAULT_IMAGE_HEIGHT_PT = 300;
const DEFAULT_IMAGE_X_PT = 90;
const DEFAULT_IMAGE_Y_PT = 72;

function ptValue(v: unknown, field: string, fallback: number, { min = 0, max = 1440 } = {}) {
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    throw new SafetyError(`${field} must be a number between ${min} and ${max} points`);
  }
  return v;
}

/**
 * Insert a PNG onto a specific slide of a Google Slides presentation. Mirrors insertImage() in
 * docs-edit.ts: uploads the PNG to the deck's allowlisted Drive folder, grants a transient
 * link-only "anyone with the link" reader permission on that PNG only (never on the deck),
 * calls Slides presentations.batchUpdate createImage, and revokes the permission in finally on
 * every exit path. Fails closed when DEFAULT_SHARE_DOMAIN is unset.
 */
export async function insertSlideImage(
  creds: TenantCreds,
  args: {
    presentationId: string;
    slideId: string;
    imageBase64: string;
    widthPt?: number;
    heightPt?: number;
    xPt?: number;
    yPt?: number;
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
      `image is ${bytes.length} bytes, over the 2 MiB cap for gdrive_slides_insert_image`,
    );
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE))
    throw new SafetyError(
      'imageBase64 is not a PNG (only PNG images are inserted; anything else is refused before anything is written to Drive)',
    );
  const slideId = typeof args.slideId === 'string' ? args.slideId.trim() : '';
  if (!slideId || !/^[A-Za-z0-9_-]{1,128}$/.test(slideId))
    throw new SafetyError('slideId must be a valid slide object id from gdrive_slides_read');

  const widthPt = ptValue(args.widthPt, 'widthPt', DEFAULT_IMAGE_WIDTH_PT, { min: 1, max: 1440 });
  const heightPt = ptValue(args.heightPt, 'heightPt', DEFAULT_IMAGE_HEIGHT_PT, {
    min: 1,
    max: 1440,
  });
  const xPt = ptValue(args.xPt, 'xPt', DEFAULT_IMAGE_X_PT, { min: 0, max: 1440 });
  const yPt = ptValue(args.yPt, 'yPt', DEFAULT_IMAGE_Y_PT, { min: 0, max: 1440 });

  if (!creds.defaultShare) {
    throw new SafetyError(
      `this tenant has no DEFAULT_SHARE_DOMAIN (int--gdrive--${creds.slug}--DEFAULT_SHARE_DOMAIN); gdrive_slides_insert_image fails closed instead of widening who can read the image. Ask the hub operator to configure it.`,
    );
  }

  const meta = await assertPresentation(creds, args.presentationId, opts);
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const p = await slidesJson<any>(
    creds,
    'GET',
    `/presentations/${encodeURIComponent(meta.id)}`,
    undefined,
    opts,
  );
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const exists = (p?.slides ?? []).some((s: any) => s.objectId === slideId);
  if (!exists) {
    throw new SafetyError(
      `slideId '${slideId.slice(0, 60)}' was not found in presentation '${meta.id}' (ids come from gdrive_slides_read)`,
    );
  }

  const name = assertName(`${meta.name.slice(0, 60)} - slide image.png`, 'name');
  let imageFileId: string | null = null;
  let permissionId: string | null = null;
  let permissionRequested = false;
  let primaryError: unknown = null;
  let hadPrimaryError = false;
  let cleanupErrorDetail: string | null = null;
  let result: {
    id: string;
    name: string;
    webViewLink?: string;
    slideId: string;
    objectId?: string;
    imageFileId: string;
    imageBytes: number;
    revisionId?: string;
  } | null = null;
  const deleteWithRetry = async (fileId: string, id: string): Promise<void> => {
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await deletePermission(creds, fileId, id, opts);
        return;
      } catch (err) {
        if (err instanceof GoogleApiError && err.status === 404) return;
        lastErr = err;
      }
    }
    throw lastErr;
  };
  try {
    const uploaded = await uploadStoredFile(
      creds,
      // biome-ignore lint/style/noNonNullAssertion: allowlist checked before upload
      meta.parents?.[0] ?? creds.folderAllowlist[0]!,
      name,
      'image/png',
      bytes,
      opts,
    );
    imageFileId = uploaded.id;
    permissionRequested = true;
    permissionId = await createLinkReaderPermission(creds, uploaded.id, opts);
    const url = `https://drive.google.com/uc?id=${encodeURIComponent(uploaded.id)}&export=download`;
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const r = await slidesJson<any>(
      creds,
      'POST',
      `/presentations/${encodeURIComponent(meta.id)}:batchUpdate`,
      {
        requests: [
          {
            createImage: {
              url,
              elementProperties: {
                pageObjectId: slideId,
                size: {
                  width: { magnitude: widthPt, unit: 'PT' },
                  height: { magnitude: heightPt, unit: 'PT' },
                },
                transform: {
                  scaleX: 1,
                  scaleY: 1,
                  translateX: xPt,
                  translateY: yPt,
                  unit: 'PT',
                },
              },
            },
          },
        ],
        writeControl: { requiredRevisionId: args.revisionId ?? p.revisionId },
      },
      opts,
    );
    result = {
      id: meta.id,
      name: meta.name,
      webViewLink: meta.webViewLink,
      slideId,
      objectId: r?.replies?.[0]?.createImage?.objectId,
      imageFileId: uploaded.id,
      imageBytes: bytes.length,
      revisionId: r?.writeControl?.requiredRevisionId,
    };
  } catch (err) {
    hadPrimaryError = true;
    primaryError = err;
  } finally {
    if (imageFileId && (permissionId || permissionRequested)) {
      const cleanupErrors: string[] = [];
      let needsListFallback = !permissionId;
      if (permissionId) {
        try {
          await deleteWithRetry(imageFileId, permissionId);
        } catch (err) {
          needsListFallback = true;
          cleanupErrors.push(err instanceof Error ? err.message : String(err));
        }
      }
      if (needsListFallback) {
        try {
          const perms = await listPermissions(creds, imageFileId, opts);
          const anyonePerms = perms.filter((perm) => perm.type === 'anyone' && perm.id);
          let fallbackDeleteFailed = false;
          for (const perm of anyonePerms) {
            try {
              await deleteWithRetry(imageFileId, perm.id);
            } catch (err) {
              fallbackDeleteFailed = true;
              cleanupErrors.push(err instanceof Error ? err.message : String(err));
            }
          }
          if (!fallbackDeleteFailed) {
            const remaining = await listPermissions(creds, imageFileId, opts);
            if (!remaining.some((perm) => perm.type === 'anyone')) {
              cleanupErrors.length = 0;
            }
          }
        } catch (err) {
          cleanupErrors.push(err instanceof Error ? err.message : String(err));
        }
      }
      if (cleanupErrors.length) {
        cleanupErrorDetail = cleanupErrors.join('; ');
      }
    }
  }
  if (cleanupErrorDetail) {
    if (hadPrimaryError) {
      throw new Error(
        `gdrive_slides_insert_image failed (${primaryError instanceof Error ? primaryError.message : String(primaryError)}) and transient permission cleanup also failed on file '${imageFileId}': ${cleanupErrorDetail}`,
        { cause: primaryError },
      );
    }
    throw new Error(
      `transient public permission cleanup failed on uploaded image file '${imageFileId}': ${cleanupErrorDetail}`,
    );
  }
  if (hadPrimaryError) throw primaryError;
  // biome-ignore lint/style/noNonNullAssertion: assigned on every non-throwing path above
  return result!;
}
