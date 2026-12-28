import { z } from 'zod';
import type { DocsRequest } from './docs-markdown.js';

const text = (max = 120) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
    .regex(/^[^\x00-\x1f<>]+$/);
const color = z.string().regex(/^#[0-9a-f]{6}$/i);
const publicUrl = text(2000).refine((v) => {
  try {
    const u = new URL(v);
    return (
      u.protocol === 'https:' &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      /^[a-z][a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) &&
      !/(^|\.)(localhost|local|internal)$/.test(u.hostname)
    );
  } catch {
    return false;
  }
}, 'Logo must be an already-public HTTPS image without query credentials');
/** Wire contract shared with agent-packs' canonical axle-brand-v1 block. Approval is
 * a workflow record, not proof of the calling person's identity. */
export const brandProfileSchema = z
  .object({
    schemaVersion: z.literal(1),
    company: text(),
    revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    status: z.enum(['DRAFT', 'LOCKED']),
    colors: z.object({ primary: color, secondary: color, accent: color, muted: color }).strict(),
    fonts: z.object({ heading: text(80), body: text(80) }).strict(),
    logo: z
      .object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), publicUrl: publicUrl.optional() })
      .strict()
      .nullable(),
    footerText: text(200).optional(),
    approval: z
      .object({
        by: text(),
        at: text().refine((v) => /^\d{4}-\d\d-\d\dT/.test(v) && Number.isFinite(Date.parse(v))),
        evidence: text(1000),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .superRefine((p, ctx) => {
    if ((p.status === 'LOCKED') !== !!p.approval)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'LOCKED requires recorded owner approval; DRAFT must clear it',
      });
  });
export type BrandProfile = z.infer<typeof brandProfileSchema>;
function rgb(hex: string) {
  return {
    red: parseInt(hex.slice(1, 3), 16) / 255,
    green: parseInt(hex.slice(3, 5), 16) / 255,
    blue: parseInt(hex.slice(5, 7), 16) / 255,
  };
}
export function namedBrandStyles(p: BrandProfile): DocsRequest[] {
  return [
    'NORMAL_TEXT',
    'TITLE',
    'SUBTITLE',
    'HEADING_1',
    'HEADING_2',
    'HEADING_3',
    'HEADING_4',
    'HEADING_5',
    'HEADING_6',
  ].map((namedStyleType) => ({
    updateNamedStyle: {
      namedStyle: {
        namedStyleType,
        textStyle: {
          weightedFontFamily: {
            fontFamily: namedStyleType === 'NORMAL_TEXT' ? p.fonts.body : p.fonts.heading,
          },
          foregroundColor: {
            color: {
              rgbColor: rgb(
                namedStyleType === 'NORMAL_TEXT' ? p.colors.secondary : p.colors.primary,
              ),
            },
          },
        },
      },
      fields: 'namedStyleType,textStyle.weightedFontFamily,textStyle.foregroundColor',
    },
  }));
}
export type BrandBatch = (requests: DocsRequest[]) => Promise<{
  writeControl?: { requiredRevisionId?: string };
  replies?: Array<{ createHeader?: { headerId?: string }; createFooter?: { footerId?: string } }>;
}>;

/** Horizontal header mark. Width only: Docs keeps the image's aspect ratio. */
export const HEADER_LOGO_WIDTH_PT = 108;

export interface TableChrome {
  /** Header-row cell fill. Legacy style-config `table.headerFill`. */
  headerFill: string;
  /** Header-row text. Legacy `table.headerText`. */
  headerText: string;
  /** Border on every cell. Legacy `table.border`. */
  border: string;
}

const HEADER_FILL_KEYS = ['headerFill', 'headerBackground', 'header_fill', 'headerBg'] as const;
const HEADER_TEXT_KEYS = ['headerText', 'headerColor', 'header_text', 'headerForeground'] as const;
const BORDER_KEYS = ['border', 'borderColor', 'borders', 'border_color'] as const;

function pickHex(
  table: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = table?.[key];
    if (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)) return value;
  }
  return undefined;
}

/**
 * Table chrome from a brand profile or a legacy style-config.
 * Accent fill + primary header text + primary borders. With no accent (legacy configs that
 * only named a primary), the header fill is primary and the header text is white.
 * Explicit `table.headerFill` / `headerText` / `border` and their aliases win over that derivation.
 */
export function tableChromeFromStyle(style: {
  colors?: { primary?: string; accent?: string | null };
  table?: Record<string, unknown>;
}): TableChrome {
  const primary =
    style.colors?.primary && /^#[0-9a-f]{6}$/i.test(style.colors.primary)
      ? style.colors.primary
      : '#000000';
  const accent =
    typeof style.colors?.accent === 'string' && /^#[0-9a-f]{6}$/i.test(style.colors.accent)
      ? style.colors.accent
      : '';
  const derived: TableChrome = accent
    ? { headerFill: accent, headerText: primary, border: primary }
    : { headerFill: primary, headerText: '#ffffff', border: primary };
  return {
    headerFill: pickHex(style.table, HEADER_FILL_KEYS) ?? derived.headerFill,
    headerText: pickHex(style.table, HEADER_TEXT_KEYS) ?? derived.headerText,
    border: pickHex(style.table, BORDER_KEYS) ?? derived.border,
  };
}

export function tableChromeFromBrand(p: {
  colors: { primary: string; accent?: string | null };
}): TableChrome {
  return tableChromeFromStyle({ colors: p.colors });
}

function borderOf(hex: string) {
  return {
    color: { color: { rgbColor: rgb(hex) } },
    width: { magnitude: 1, unit: 'PT' },
    dashStyle: 'SOLID',
  };
}

interface TableInfo {
  startIndex: number;
  rows: number;
  columns: number;
  headerParagraphs: { startIndex: number; endIndex: number }[];
}

/** Top-level and nested tables. Indices are the Docs body indices `documents.get` reports. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export function docTableInfos(doc: any): TableInfo[] {
  const out: TableInfo[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const walk = (content: any[] | undefined) => {
    for (const el of content ?? []) {
      if (!el?.table || typeof el.startIndex !== 'number') continue;
      const rows = el.table.tableRows ?? [];
      const columns = rows[0]?.tableCells?.length ?? el.table.columns ?? 0;
      const headerParagraphs: { startIndex: number; endIndex: number }[] = [];
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      rows.forEach((row: any, r: number) => {
        for (const cell of row?.tableCells ?? []) {
          if (r === 0) {
            for (const para of cell?.content ?? []) {
              if (
                !para?.paragraph ||
                typeof para.startIndex !== 'number' ||
                typeof para.endIndex !== 'number'
              )
                continue;
              if (para.endIndex - para.startIndex <= 1) continue;
              headerParagraphs.push({ startIndex: para.startIndex, endIndex: para.endIndex - 1 });
            }
          }
          walk(cell?.content);
        }
      });
      out.push({ startIndex: el.startIndex, rows: rows.length, columns, headerParagraphs });
    }
  };
  walk(doc?.body?.content);
  return out;
}

/** Header fill and text color, plus a border on every cell. Does not insert or delete text. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export function tableChromeRequests(doc: any, chrome: TableChrome): DocsRequest[] {
  const requests: DocsRequest[] = [];
  const edge = borderOf(chrome.border);
  const fill = { color: { rgbColor: rgb(chrome.headerFill) } };
  const text = { color: { rgbColor: rgb(chrome.headerText) } };
  for (const table of docTableInfos(doc)) {
    if (table.rows < 1 || table.columns < 1) continue;
    for (let r = 0; r < table.rows; r++) {
      for (let c = 0; c < table.columns; c++) {
        const header = r === 0;
        const tableCellStyle: Record<string, unknown> = {
          borderTop: edge,
          borderBottom: edge,
          borderLeft: edge,
          borderRight: edge,
        };
        const fields = ['borderTop', 'borderBottom', 'borderLeft', 'borderRight'];
        if (header) {
          tableCellStyle.backgroundColor = fill;
          fields.push('backgroundColor');
        }
        requests.push({
          updateTableCellStyle: {
            tableRange: {
              tableCellLocation: {
                tableStartLocation: { index: table.startIndex },
                rowIndex: r,
                columnIndex: c,
              },
              rowSpan: 1,
              columnSpan: 1,
            },
            tableCellStyle,
            fields: fields.join(','),
          },
        });
      }
    }
    for (const para of table.headerParagraphs) {
      requests.push({
        updateTextStyle: {
          range: { startIndex: para.startIndex, endIndex: para.endIndex },
          textStyle: { foregroundColor: text, bold: true },
          fields: 'foregroundColor,bold',
        },
      });
    }
  }
  return requests;
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function defaultSegmentId(doc: any, kind: 'header' | 'footer'): string | undefined {
  const styleKey = kind === 'header' ? 'defaultHeaderId' : 'defaultFooterId';
  const id = doc?.documentStyle?.[styleKey];
  if (typeof id === 'string' && id) return id;
  const bag = doc?.[kind === 'header' ? 'headers' : 'footers'];
  if (!bag || typeof bag !== 'object') return undefined;
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  for (const [key, value] of Object.entries(bag as Record<string, any>)) {
    const found = value?.headerId ?? value?.footerId ?? key;
    if (typeof found === 'string' && found) return found;
  }
  return undefined;
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export function existingDefaultHeaderId(doc: any): string | undefined {
  return defaultSegmentId(doc, 'header');
}

const BRAND_REQUESTS = new Set([
  'updateNamedStyle',
  'updateTableCellStyle',
  'updateTextStyle',
  'createHeader',
  'createFooter',
  'insertInlineImage',
  'insertText',
]);

/** Brand batches may style the body and write a header or footer segment. They must not rewrite body text. */
export function assertBrandRequests(requests: DocsRequest[]): void {
  for (const request of requests) {
    for (const kind of Object.keys(request)) {
      if (!BRAND_REQUESTS.has(kind))
        throw new Error(`brand styling must not change document text (${kind})`);
      if (kind === 'insertText') {
        const insert = request.insertText as {
          location?: unknown;
          endOfSegmentLocation?: { segmentId?: string };
        };
        if (insert.location || !insert.endOfSegmentLocation?.segmentId)
          throw new Error('brand styling must not insert body text');
      }
      if (kind === 'insertInlineImage') {
        const image = request.insertInlineImage as {
          location?: unknown;
          endOfSegmentLocation?: { segmentId?: string };
        };
        if (image.location || !image.endOfSegmentLocation?.segmentId)
          throw new Error('brand logo must be placed in a header segment');
      }
    }
  }
}

export interface BrandApplyResult {
  warnings: string[];
  tables: number;
  /** omitted: logo null or private; created: new default header; reused: an existing default header. */
  headerLogo: 'omitted' | 'created' | 'reused';
}

export async function applyBrand(
  p: BrandProfile,
  batch: BrandBatch,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  doc?: any,
): Promise<BrandApplyResult> {
  const warnings: string[] = [];
  const tables = docTableInfos(doc ?? {}).length;
  await batch([...namedBrandStyles(p), ...tableChromeRequests(doc ?? {}, tableChromeFromBrand(p))]);
  let headerLogo: BrandApplyResult['headerLogo'] = 'omitted';
  if (p.logo && !p.logo.publicUrl)
    warnings.push(
      'Logo omitted: Google Docs requires an already-public image URL. The private logo was not published.',
    );
  if (p.logo?.publicUrl) {
    let headerSegment = existingDefaultHeaderId(doc);
    if (headerSegment) headerLogo = 'reused';
    else {
      const created = await batch([{ createHeader: { type: 'DEFAULT' } }]);
      headerSegment = created.replies?.[0]?.createHeader?.headerId;
      if (!headerSegment) throw new Error('Google Docs did not return a header id');
      headerLogo = 'created';
    }
    await batch([
      {
        insertInlineImage: {
          uri: p.logo.publicUrl,
          endOfSegmentLocation: { segmentId: headerSegment },
          objectSize: { width: { magnitude: HEADER_LOGO_WIDTH_PT, unit: 'PT' } },
        },
      },
    ]);
  }
  if (p.footerText) {
    let footerSegment = defaultSegmentId(doc, 'footer');
    if (!footerSegment) {
      const created = await batch([{ createFooter: { type: 'DEFAULT' } }]);
      footerSegment = created.replies?.[0]?.createFooter?.footerId;
      if (!footerSegment) throw new Error('Google Docs did not return a footer id');
    }
    await batch([
      { insertText: { text: p.footerText, endOfSegmentLocation: { segmentId: footerSegment } } },
    ]);
  }
  return { warnings, tables, headerLogo };
}
