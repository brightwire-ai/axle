import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyBrand,
  assertBrandRequests,
  type BrandProfile,
  brandProfileSchema,
  namedBrandStyles,
  tableChromeFromBrand,
  tableChromeFromStyle,
  tableChromeRequests,
} from '../brand-profile.js';

const p: BrandProfile = {
  schemaVersion: 1,
  company: 'Example Firm',
  revision: 1,
  status: 'LOCKED',
  colors: { primary: '#112233', secondary: '#334455', accent: '#DDAA33', muted: '#666666' },
  fonts: { heading: 'Georgia', body: 'Arial' },
  logo: null,
  approval: { by: 'owner', at: '2026-09-27T12:00:00Z', evidence: 'Approved revision 1' },
};
test('strict contract refuses malformed profiles and absent approval', () => {
  assert.deepEqual(brandProfileSchema.parse(p), p);
  for (const v of [
    { ...p, approval: null },
    { ...p, status: 'DRAFT' },
    { ...p, colors: { ...p.colors, primary: 'red' } },
    { ...p, command: 'x' },
    { ...p, logo: { sha256: '0'.repeat(64), publicUrl: 'https://localhost/logo.png' } },
    { ...p, logo: { sha256: '0'.repeat(64), publicUrl: 'https://example.com/logo.png?token=x' } },
  ])
    assert.equal(brandProfileSchema.safeParse(v).success, false);
});
test('named styles use separate heading and body fonts without resetting emphasis', () => {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const r = namedBrandStyles(p) as any[];
  assert.equal(r[0].updateNamedStyle.namedStyle.textStyle.weightedFontFamily.fontFamily, 'Arial');
  assert.equal(r[1].updateNamedStyle.namedStyle.textStyle.weightedFontFamily.fontFamily, 'Georgia');
  assert.equal(
    r[1].updateNamedStyle.namedStyle.textStyle.foregroundColor.color.rgbColor.red,
    17 / 255,
  );
  assert.ok(r.every((x) => !x.updateNamedStyle.fields.includes('bold')));
});
test('header/footer use returned segment ids, private logos are not published', async () => {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const requests: any[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const batch = async (r: any[]) => {
    requests.push(...r);
    return {
      replies: r.map((x) =>
        x.createHeader
          ? { createHeader: { headerId: 'h1' } }
          : x.createFooter
            ? { createFooter: { footerId: 'f1' } }
            : {},
      ),
    };
  };
  const v = {
    ...p,
    logo: { sha256: '0'.repeat(64), publicUrl: 'https://example.com/logo.png' },
    footerText: 'Example Firm',
  };
  assert.deepEqual(await applyBrand(v, batch), { warnings: [], tables: 0, headerLogo: 'created' });
  assert.equal(
    requests.find((x) => x.insertInlineImage).insertInlineImage.endOfSegmentLocation.segmentId,
    'h1',
  );
  assert.equal(requests.find((x) => x.insertText).insertText.endOfSegmentLocation.segmentId, 'f1');
  requests.length = 0;
  const omitted = await applyBrand({ ...p, logo: { sha256: '0'.repeat(64) } }, batch);
  assert.match(omitted.warnings[0], /not published/);
  assert.equal(omitted.headerLogo, 'omitted');
  assert.equal(
    requests.some((x) => x.createHeader || x.insertInlineImage),
    false,
  );
});
test('partial API failures propagate for explicit incomplete-document reporting', async () => {
  await assert.rejects(
    () =>
      applyBrand({ ...p, footerText: 'Footer' }, async (r) => {
        if (r[0].createFooter) throw new Error('api failure');
        return {};
      }),
    /api failure/,
  );
});
test('table chrome uses accent fill, primary text and primary borders; no accent is primary fill and white text', () => {
  assert.deepEqual(tableChromeFromBrand({ colors: { primary: '#331956', accent: '#fdc65c' } }), {
    headerFill: '#fdc65c',
    headerText: '#331956',
    border: '#331956',
  });
  assert.deepEqual(tableChromeFromBrand({ colors: { primary: '#331956' } }), {
    headerFill: '#331956',
    headerText: '#ffffff',
    border: '#331956',
  });
  assert.deepEqual(
    tableChromeFromStyle({
      colors: { primary: '#331956', accent: '#fdc65c' },
      table: { headerBackground: '#aabbcc', headerColor: '#010203', borderColor: '#445566' },
    }),
    { headerFill: '#aabbcc', headerText: '#010203', border: '#445566' },
  );
  const doc = {
    body: {
      content: [
        {
          startIndex: 2,
          table: {
            tableRows: [
              {
                tableCells: [
                  { content: [{ startIndex: 5, endIndex: 11, paragraph: {} }] },
                  { content: [{ startIndex: 12, endIndex: 17, paragraph: {} }] },
                ],
              },
              {
                tableCells: [
                  { content: [{ startIndex: 20, endIndex: 23, paragraph: {} }] },
                  { content: [{ startIndex: 24, endIndex: 26, paragraph: {} }] },
                ],
              },
            ],
          },
        },
      ],
    },
  };
  const reqs = tableChromeRequests(
    doc,
    tableChromeFromBrand({ colors: { primary: '#331956', accent: '#fdc65c' } }),
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ) as any[];
  const cells = reqs.filter((r) => r.updateTableCellStyle);
  assert.equal(cells.length, 4);
  const rgb = (hex: string) => ({
    red: parseInt(hex.slice(1, 3), 16) / 255,
    green: parseInt(hex.slice(3, 5), 16) / 255,
    blue: parseInt(hex.slice(5, 7), 16) / 255,
  });
  for (const cell of cells)
    for (const side of ['borderTop', 'borderBottom', 'borderLeft', 'borderRight'])
      assert.deepEqual(
        cell.updateTableCellStyle.tableCellStyle[side].color.color.rgbColor,
        rgb('#331956'),
      );
  const headers = cells.filter((c) => c.updateTableCellStyle.tableCellStyle.backgroundColor);
  assert.equal(headers.length, 2);
  assert.deepEqual(
    headers[0].updateTableCellStyle.tableCellStyle.backgroundColor.color.rgbColor,
    rgb('#fdc65c'),
  );
  assert.equal(reqs.filter((r) => r.updateTextStyle).length, 2);
  assert.equal(
    reqs.some((r) => r.insertText || r.deleteContentRange || r.replaceAllText),
    false,
  );
});
test('an existing default header is reused and logo null creates none', async () => {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const requests: any[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const batch = async (r: any[]) => {
    requests.push(...r);
    return { replies: [{}] };
  };
  const doc = {
    documentStyle: { defaultHeaderId: 'hdr-existing' },
    headers: { 'hdr-existing': { headerId: 'hdr-existing' } },
    body: { content: [] },
  };
  const logo = { sha256: '0'.repeat(64), publicUrl: 'https://example.com/logo.png' };
  const reused = await applyBrand({ ...p, logo }, batch, doc);
  assert.equal(reused.headerLogo, 'reused');
  assert.equal(
    requests.some((x) => x.createHeader),
    false,
  );
  assert.equal(
    requests.find((x) => x.insertInlineImage).insertInlineImage.endOfSegmentLocation.segmentId,
    'hdr-existing',
  );
  requests.length = 0;
  const none = await applyBrand(p, batch, doc);
  assert.equal(none.headerLogo, 'omitted');
  assert.equal(
    requests.some((x) => x.createHeader || x.insertInlineImage || x.insertText),
    false,
  );
  assert.throws(
    () => assertBrandRequests([{ insertText: { location: { index: 1 }, text: 'x' } }]),
    /body text/,
  );
});
