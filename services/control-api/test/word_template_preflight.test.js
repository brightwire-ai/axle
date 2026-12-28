// Word template assembly preflight: a pure decision over the requested master pin, the observed
// master identity, the package part inventory, the XML of the Word parts and the tag values. It
// allows only a fill of existing plain single-line tagged controls in the exact pinned master, and
// refuses everything else with fixed reason codes. All fixtures here are synthetic.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  collectContentControlTags,
  MAX_TAG_VALUE_LENGTH,
  PREFLIGHT_REASONS,
  preflightTemplateAssembly,
} from '../src/word-template-preflight.js';

const SHA = 'a'.repeat(64);
const PIN = Object.freeze({ ref: 'templates/letter-master.dotx', versionId: 'v7', sha256: SHA });

const sdt = (
  tag,
  typeXml = '<w:text/>',
  content = '<w:p><w:r><w:t>placeholder</w:t></w:r></w:p>',
) =>
  `<w:sdt><w:sdtPr><w:alias w:val="Label"/>${
    tag === null ? '' : `<w:tag w:val="${tag}"/>`
  }<w:id w:val="12"/>${typeXml}</w:sdtPr><w:sdtContent>${content}</w:sdtContent></w:sdt>`;

const wrap = (root, body) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:${root} xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${body}</w:${root}>`;

const documentXml = (body) => wrap('document', `<w:body>${body}<w:sectPr/></w:body>`);

const CONTENT_TYPES =
  '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml"/></Types>';

const RELS_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
  '</Relationships>';

const STYLES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>';

const INERT_BODY =
  '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:bookmarkStart w:id="0" w:name="_Ref100"/>' +
  '<w:r><w:t>Scope &amp; terms</w:t></w:r><w:bookmarkEnd w:id="0"/></w:p>' +
  '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> REF _Ref100 \\h </w:instrText></w:r>' +
  '<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>' +
  '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';

function baseInput(overrides = {}) {
  return {
    requested: { ...PIN },
    observed: { ...PIN },
    parts: [
      { name: '[Content_Types].xml', size: 1200 },
      { name: '_rels/.rels', size: 600 },
      { name: 'word/document.xml', size: 9000 },
      { name: 'word/header1.xml', size: 800 },
      { name: 'word/footer1.xml', size: 700 },
      { name: 'word/styles.xml', size: 30000 },
    ],
    xmlParts: {
      '[Content_Types].xml': CONTENT_TYPES,
      '_rels/.rels': RELS_XML,
      'word/document.xml': documentXml(INERT_BODY + sdt('recipient') + sdt('subject')),
      'word/header1.xml': wrap('hdr', sdt('reference')),
      'word/footer1.xml': wrap('ftr', sdt('page-note')),
      'word/styles.xml': STYLES_XML,
    },
    tagValues: {
      recipient: 'A. Example',
      subject: 'Quarterly review',
      reference: 'REF-0001',
      'page-note': '',
    },
    ...overrides,
  };
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value)) deepFreeze(value[key]);
  }
  return value;
}

function assertRefused(result, ...codes) {
  assert.equal(result.decision, 'refuse');
  assert.equal(result.plan, null);
  for (const code of codes)
    assert.ok(result.reasons.includes(code), `${code} in ${result.reasons}`);
  assert.deepEqual(result.reasons, [...new Set(result.reasons)].sort());
  for (const reason of result.reasons) assert.ok(PREFLIGHT_REASONS.includes(reason), reason);
}

// ---------------------------------------------------------------------------------------------
// collectContentControlTags
// ---------------------------------------------------------------------------------------------

test('collect: classifies plain, rich and other controls', () => {
  const xml = documentXml(
    sdt('plain-a') +
      sdt('plain-b', '<w:text w:multiLine="0"/>') +
      sdt('plain-c', '<w:text w:multiLine="false"></w:text>') +
      sdt('rich-a', '') +
      sdt('rich-b', '<w:richText/>') +
      sdt('multi-a', '<w:text w:multiLine="true"/>') +
      sdt('multi-b', "<w:text w:multiLine='1'/>") +
      sdt(
        'date',
        '<w:date w:fullDate="2026-01-01T00:00:00Z"><w:dateFormat w:val="d MMMM yyyy"/></w:date>',
      ) +
      sdt('drop', '<w:dropDownList><w:listItem w:value="a"/></w:dropDownList>') +
      sdt('combo', '<w:comboBox/>') +
      sdt(
        'check',
        '<w14:checkbox xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w14:checked w14:val="0"/></w14:checkbox>',
      ) +
      sdt('pic', '<w:picture/>') +
      sdt(
        'repeat',
        '<w15:repeatingSection xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"/>',
      ),
  );
  const { tags, malformed } = collectContentControlTags(xml);
  assert.equal(malformed, false);
  assert.deepEqual(Object.fromEntries(tags.map((t) => [t.tag, t.kind])), {
    check: 'other',
    combo: 'other',
    date: 'other',
    drop: 'other',
    'multi-a': 'other',
    'multi-b': 'other',
    pic: 'other',
    'plain-a': 'plain',
    'plain-b': 'plain',
    'plain-c': 'plain',
    repeat: 'other',
    'rich-a': 'rich',
    'rich-b': 'rich',
  });
  assert.ok(tags.every((t) => t.occurrences === 1));
  assert.deepEqual(
    tags.map((t) => t.tag),
    tags.map((t) => t.tag).sort(),
  );
});

test('collect: counts occurrences and ignores untagged or empty-tagged controls', () => {
  const xml = documentXml(
    sdt('twice') +
      sdt(null) +
      sdt('') +
      sdt('once') +
      sdt('twice') +
      '<w:sdt/>' +
      '<w:sdt><w:sdtPr/><w:sdtContent/></w:sdt><w:sdt><w:sdtContent/></w:sdt>',
  );
  assert.deepEqual(collectContentControlTags(xml), {
    tags: [
      { tag: 'once', occurrences: 1, kind: 'plain' },
      { tag: 'twice', occurrences: 2, kind: 'plain' },
    ],
    malformed: false,
  });
});

test('collect: a repeated tag with differing kinds is reported as other', () => {
  const { tags } = collectContentControlTags(documentXml(sdt('mix') + sdt('mix', '<w:date/>')));
  assert.deepEqual(tags, [{ tag: 'mix', occurrences: 2, kind: 'other' }]);
});

test('collect: a nested control is its own control', () => {
  const inner = sdt('inner', '<w:date/>');
  const xml = documentXml(sdt('outer', '', `<w:p>${inner}</w:p>`));
  assert.deepEqual(collectContentControlTags(xml), {
    tags: [
      { tag: 'inner', occurrences: 1, kind: 'other' },
      { tag: 'outer', occurrences: 1, kind: 'rich' },
    ],
    malformed: false,
  });
});

test('collect: only w:sdtPr direct children count, in any attribute order and quoting', () => {
  const xml = documentXml(
    // w:tag and w:text nested deeper than w:sdtPr (inside a placeholder) do not describe the control.
    '<w:sdt><w:sdtPr><w:placeholder><w:tag w:val="decoy"/><w:text/></w:placeholder>' +
      "<w:tag  w:other = 'x'  w:val = 'real' ></w:tag></w:sdtPr><w:sdtContent>" +
      // A w:tag in the content is not the control's tag either.
      '<w:tag w:val="content-decoy"/></w:sdtContent></w:sdt>' +
      // A w:sdtPr that is not a child of w:sdt is not a control.
      '<w:p><w:sdtPr><w:tag w:val="orphan"/></w:sdtPr></w:p>',
  );
  assert.deepEqual(collectContentControlTags(xml), {
    tags: [{ tag: 'real', occurrences: 1, kind: 'rich' }],
    malformed: false,
  });
});

test('collect: decodes the five predefined entities only', () => {
  const ok = collectContentControlTags(documentXml(sdt('a&amp;b&lt;c&gt;d&quot;e&apos;f')));
  assert.deepEqual(ok, {
    tags: [{ tag: 'a&b<c>d"e\'f', occurrences: 1, kind: 'plain' }],
    malformed: false,
  });
  // &amp;lt; decodes once, never twice.
  assert.equal(collectContentControlTags(documentXml(sdt('x&amp;lt;'))).tags[0].tag, 'x&lt;');

  for (const bad of ['a&#65;b', 'a&#x41;b', 'a&nbsp;b', 'a&custom;b', 'a & b', 'a&amp']) {
    const result = collectContentControlTags(documentXml(sdt(bad) + sdt('good')));
    assert.equal(result.malformed, true, bad);
    assert.deepEqual(result.tags, [{ tag: 'good', occurrences: 1, kind: 'plain' }], bad);
  }
});

test('collect: unbalanced or unscannable markup is malformed', () => {
  const open = '<w:sdt><w:sdtPr><w:tag w:val="t"/><w:text/></w:sdtPr><w:sdtContent></w:sdtContent>';
  const cases = {
    'missing close': documentXml(open),
    'extra close': documentXml(`${sdt('t')}</w:sdt>`),
    'close without open': '</w:sdt>',
    'crossed nesting': '<w:body><w:sdt><w:p></w:sdt></w:p></w:body>',
    'unterminated comment': `${sdt('t')}<!-- never closed`,
    'unterminated cdata': `${sdt('t')}<![CDATA[ never closed`,
    doctype: `<!DOCTYPE d [<!ENTITY e "x">]>${sdt('t')}`,
    'unquoted attribute': '<w:sdt><w:sdtPr><w:tag w:val=t/></w:sdtPr></w:sdt>',
    'stray angle bracket': `${sdt('t')}<w:p> a < b </w:p>`,
    'two tag elements': documentXml(
      '<w:sdt><w:sdtPr><w:tag w:val="a"/><w:tag w:val="b"/></w:sdtPr><w:sdtContent/></w:sdt>',
    ),
    'two property blocks': documentXml(
      '<w:sdt><w:sdtPr><w:tag w:val="a"/></w:sdtPr><w:sdtPr><w:text/></w:sdtPr></w:sdt>',
    ),
  };
  for (const [label, xml] of Object.entries(cases)) {
    assert.equal(collectContentControlTags(xml).malformed, true, label);
  }
  for (const notXml of [undefined, null, 7, {}, ['<w:sdt/>']]) {
    assert.deepEqual(collectContentControlTags(notXml), { tags: [], malformed: true });
  }
});

test('collect: comments, CDATA and processing instructions hide their content', () => {
  const xml = documentXml(
    `<!-- ${sdt('in-comment')} <w:sdt> -->` +
      `<w:p><w:r><w:t><![CDATA[ ${sdt('in-cdata')} </w:sdt> ]]></w:t></w:r></w:p>` +
      '<?pi <w:sdt> ?>' +
      sdt('visible'),
  );
  assert.deepEqual(collectContentControlTags(xml), {
    tags: [{ tag: 'visible', occurrences: 1, kind: 'plain' }],
    malformed: false,
  });
});

test('collect: a part with no single root element is malformed', () => {
  for (const xml of [
    '',
    '   \n\t ',
    'this is not xml at all',
    '<?xml version="1.0"?>',
    '<?xml version="1.0"?>\n<!-- only a comment -->',
    '<![CDATA[<w:document/>]]>',
  ]) {
    assert.deepEqual(collectContentControlTags(xml), { tags: [], malformed: true }, xml);
  }
  // Two roots are not one document either.
  const ns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  assert.equal(collectContentControlTags(`<w:hdr ${ns}/><w:hdr ${ns}/>`).malformed, true);
  assert.equal(collectContentControlTags(`${wrap('hdr', sdt('a'))}<w:hdr ${ns}/>`).malformed, true);
  assert.deepEqual(collectContentControlTags(`<w:hdr ${ns}/>`), { tags: [], malformed: false });
});

test('collect: a repeated attribute on one element is malformed', () => {
  for (const xml of [
    documentXml(sdt('a').replace('<w:tag w:val="a"/>', '<w:tag w:val="a" w:val="b"/>')),
    documentXml(sdt('a', '<w:text w:multiLine="0" w:multiLine="1"/>')),
    documentXml(`<w:p w:rsidR="1" w:rsidR='2'/>${sdt('a')}`),
  ]) {
    assert.equal(collectContentControlTags(xml).malformed, true, xml);
    const input = baseInput();
    input.xmlParts['word/document.xml'] = xml;
    assertRefused(preflightTemplateAssembly(input), 'package-malformed');
  }
  // The same name under two elements, or two different names on one, is ordinary markup.
  const fine = documentXml(`<w:p w:rsidR="1" w:rsidP="1"/><w:p w:rsidR="1"/>${sdt('a')}`);
  assert.equal(collectContentControlTags(fine).malformed, false);
});

test('collect: prototype-named tags are ordinary tags', () => {
  const { tags, malformed } = collectContentControlTags(
    documentXml(sdt('constructor') + sdt('__proto__') + sdt('toString')),
  );
  assert.equal(malformed, false);
  assert.deepEqual(
    tags.map((t) => [t.tag, t.occurrences]),
    [
      ['__proto__', 1],
      ['constructor', 1],
      ['toString', 1],
    ],
  );
});

// ---------------------------------------------------------------------------------------------
// preflightTemplateAssembly
// ---------------------------------------------------------------------------------------------

test('allow: pinned master matches and every plain tag has a value', () => {
  const result = preflightTemplateAssembly(baseInput());
  assert.deepEqual(result, {
    decision: 'allow',
    reasons: [],
    missingTags: [],
    duplicateTags: [],
    unknownTags: [],
    unsupportedTags: [],
    plan: [
      { tag: 'page-note', part: 'word/footer1.xml', value: '' },
      { tag: 'recipient', part: 'word/document.xml', value: 'A. Example' },
      { tag: 'reference', part: 'word/header1.xml', value: 'REF-0001' },
      { tag: 'subject', part: 'word/document.xml', value: 'Quarterly review' },
    ],
  });
});

test('allow: observed hash compares case-insensitively and settings.xml is not required', () => {
  const input = baseInput({ observed: { ...PIN, sha256: SHA.toUpperCase() } });
  assert.ok(!input.parts.some((p) => p.name === 'word/settings.xml'));
  assert.equal(preflightTemplateAssembly(input).decision, 'allow');
});

test('allow: null-prototype tag values are plain', () => {
  const tagValues = Object.assign(Object.create(null), baseInput().tagValues);
  assert.equal(preflightTemplateAssembly(baseInput({ tagValues })).decision, 'allow');
});

test('allow: values at the length limit and with supplementary characters pass', () => {
  const input = baseInput();
  input.tagValues.subject = 'x'.repeat(MAX_TAG_VALUE_LENGTH);
  input.tagValues.recipient = 'caf\u00e9 \u{1F600} \ud7ff\ue000\ufffd';
  assert.equal(preflightTemplateAssembly(input).decision, 'allow');
});

test('refuse: incomplete master pin', () => {
  const pins = [
    { ...PIN, versionId: undefined },
    { ...PIN, versionId: '' },
    { ...PIN, ref: '' },
    { ...PIN, ref: 42 },
    { ...PIN, sha256: '' },
    { ...PIN, sha256: 'abc123' },
    { ...PIN, sha256: SHA.toUpperCase() },
    { ...PIN, sha256: `${SHA}0` },
    { ...PIN, sha256: `${'a'.repeat(63)}g` },
    { ...PIN, sha256: `${SHA}\n` },
  ];
  for (const requested of pins) {
    // The observed identity equals the pin, so the pin itself is the only problem.
    const result = preflightTemplateAssembly(baseInput({ requested, observed: { ...requested } }));
    assertRefused(result, 'master-pin-incomplete');
    assert.deepEqual(result.reasons, ['master-pin-incomplete'], JSON.stringify(requested));
  }
  const { versionId: _dropped, ...noVersion } = PIN;
  assertRefused(
    preflightTemplateAssembly(baseInput({ requested: noVersion })),
    'master-pin-incomplete',
  );
});

test('refuse: unreadable master', () => {
  for (const observed of [null, undefined, 'missing', 0, []]) {
    const result = preflightTemplateAssembly(baseInput({ observed }));
    assertRefused(result, 'master-unreadable');
    assert.deepEqual(result.reasons, ['master-unreadable']);
  }
});

test('refuse: observed ref, version or hash differs from the pin', () => {
  const stale = preflightTemplateAssembly(baseInput({ observed: { ...PIN, versionId: 'v8' } }));
  assertRefused(stale, 'master-version-stale');
  assert.deepEqual(stale.reasons, ['master-version-stale']);

  const hash = preflightTemplateAssembly(
    baseInput({ observed: { ...PIN, sha256: 'b'.repeat(64) } }),
  );
  assertRefused(hash, 'master-hash-mismatch');
  assert.deepEqual(hash.reasons, ['master-hash-mismatch']);

  const ref = preflightTemplateAssembly(
    baseInput({ observed: { ...PIN, ref: 'templates/other-master.dotx' } }),
  );
  assertRefused(ref, 'master-ref-mismatch');
  assert.deepEqual(ref.reasons, ['master-ref-mismatch']);

  const all = preflightTemplateAssembly(baseInput({ observed: {} }));
  assert.deepEqual(all.reasons, [
    'master-hash-mismatch',
    'master-ref-mismatch',
    'master-version-stale',
  ]);
});

test('refuse: macro, signature and embedded-object parts', () => {
  const names = [
    'word/vbaProject.bin',
    'word/VBAPROJECT.BIN',
    'word/vbaProjectSignature.bin',
    'word/vbaData.xml',
    '_xmlsignatures/sig1.xml',
    'word/embeddings/oleObject1.bin',
  ];
  for (const name of names) {
    const input = baseInput();
    input.parts.push({ name, size: 10 });
    if (name.endsWith('.xml')) input.xmlParts[name] = '<root/>';
    input.xmlParts['[Content_Types].xml'] = input.xmlParts['[Content_Types].xml'].replace(
      '</Types>',
      '<Default Extension="bin" ContentType="application/octet-stream"/></Types>',
    );
    const result = preflightTemplateAssembly(input);
    assertRefused(result, 'package-macros-or-embedded');
    assert.deepEqual(result.reasons, ['package-macros-or-embedded'], name);
  }

  // An embedded non-OLE payload under word/embeddings is not this reason.
  const benign = baseInput();
  benign.parts.push({ name: 'word/embeddings/sheet1.xlsx', size: 10 });
  benign.xmlParts['[Content_Types].xml'] = benign.xmlParts['[Content_Types].xml'].replace(
    '</Types>',
    '<Default Extension="xlsx" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"/></Types>',
  );
  assert.equal(preflightTemplateAssembly(benign).decision, 'allow');
});

test('refuse: macro-enabled content types', () => {
  for (const marker of [
    'application/vnd.ms-word.template.macroEnabledTemplate.main+xml',
    'application/vnd.ms-office.vbaProject',
  ]) {
    const input = baseInput();
    input.xmlParts['[Content_Types].xml'] = CONTENT_TYPES.replace(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml',
      marker,
    );
    const result = preflightTemplateAssembly(input);
    assertRefused(result, 'package-macros-or-embedded');
    assert.deepEqual(result.reasons, ['package-macros-or-embedded']);
  }
  // The content types stream is required.
  const without = baseInput();
  delete without.xmlParts['[Content_Types].xml'];
  const withoutResult = preflightTemplateAssembly(without);
  assertRefused(withoutResult, 'package-malformed');
  assert.deepEqual(withoutResult.reasons, ['package-malformed']);
});

test('refuse: unsafe part paths', () => {
  const names = [
    '../evil.xml',
    'word/../../evil.xml',
    'word/..',
    '/word/absolute.xml',
    'C:/word/absolute.xml',
    'word\\evil.xml',
    'word/document.xml',
    'WORD/Document.xml',
  ];
  for (const name of names) {
    const input = baseInput();
    input.parts.push({ name, size: 10 });
    const result = preflightTemplateAssembly(input);
    assertRefused(result, 'package-unsafe-path');
    assert.deepEqual(result.reasons, ['package-unsafe-path'], name);
  }
  // Dots inside a segment are not a `..` segment.
  const dotted = baseInput();
  dotted.parts.push({ name: 'word/media/image..1.png', size: 10 });
  dotted.xmlParts['[Content_Types].xml'] = dotted.xmlParts['[Content_Types].xml'].replace(
    '</Types>',
    '<Default Extension="png" ContentType="image/png"/></Types>',
  );
  assert.equal(preflightTemplateAssembly(dotted).decision, 'allow');
});

test('refuse: malformed package inventory', () => {
  for (const parts of [undefined, null, [], 'word/document.xml', { length: 3 }]) {
    assertRefused(preflightTemplateAssembly(baseInput({ parts })), 'package-malformed');
  }
  for (const required of ['[Content_Types].xml', '_rels/.rels', 'word/document.xml']) {
    const input = baseInput();
    input.parts = input.parts.filter((p) => p.name !== required);
    assertRefused(preflightTemplateAssembly(input), 'package-malformed');
  }
  for (const entry of [
    null,
    'word/x.xml',
    {},
    { name: '', size: 1 },
    { name: 'a.xml' },
    { name: 'a.xml', size: -1 },
    { name: 'a.xml', size: Number.NaN },
    { name: 7, size: 1 },
  ]) {
    const input = baseInput();
    input.parts.push(entry);
    const result = preflightTemplateAssembly(input);
    assert.deepEqual(result.reasons, ['package-malformed'], JSON.stringify(entry));
  }
});

test('refuse: missing or malformed Word XML', () => {
  const noDocument = baseInput();
  delete noDocument.xmlParts['word/document.xml'];
  const missing = preflightTemplateAssembly(noDocument);
  assertRefused(missing, 'package-malformed');
  assert.ok(!missing.reasons.includes('no-tagged-controls'));

  for (const xmlParts of [undefined, null, 'xml', [], { 'word/document.xml': 5 }]) {
    assertRefused(preflightTemplateAssembly(baseInput({ xmlParts })), 'package-malformed');
  }

  const unbalanced = baseInput();
  unbalanced.xmlParts['word/document.xml'] = documentXml(
    `${sdt('recipient')}${sdt('subject')}<w:sdt><w:sdtPr><w:text/></w:sdtPr>`,
  );
  const result = preflightTemplateAssembly(unbalanced);
  assertRefused(result, 'package-malformed');
  assert.deepEqual(result.reasons, ['package-malformed']);

  const badHeader = baseInput();
  badHeader.xmlParts['word/header1.xml'] = wrap('hdr', `${sdt('reference')}</w:sdt>`);
  assert.deepEqual(preflightTemplateAssembly(badHeader).reasons, ['package-malformed']);

  const entity = baseInput();
  entity.xmlParts['word/footer1.xml'] = wrap('ftr', sdt('page-note') + sdt('n&#49;'));
  assert.deepEqual(preflightTemplateAssembly(entity).reasons, ['package-malformed']);
});

test('refuse: header or footer XML and inventory must agree', () => {
  // A footer listed in the package but not supplied could hide a duplicate tag.
  const unscanned = baseInput();
  unscanned.parts.push({ name: 'word/footer2.xml', size: 10 });
  assert.deepEqual(preflightTemplateAssembly(unscanned).reasons, ['package-malformed']);

  // XML for a part the package does not list is not part of the master.
  const unlisted = baseInput();
  unlisted.xmlParts['word/header2.xml'] = wrap('hdr', '<w:p/>');
  assert.deepEqual(preflightTemplateAssembly(unlisted).reasons, ['package-malformed']);
});

test('refuse: a plain tag with no value is missing', () => {
  const input = baseInput();
  delete input.tagValues.subject;
  delete input.tagValues.reference;
  const result = preflightTemplateAssembly(input);
  assertRefused(result, 'missing-tags');
  assert.deepEqual(result.reasons, ['missing-tags']);
  assert.deepEqual(result.missingTags, ['reference', 'subject']);
});

test('refuse: duplicate tags within a part and across parts', () => {
  const within = baseInput();
  within.xmlParts['word/document.xml'] = documentXml(
    sdt('recipient') + sdt('subject') + sdt('recipient'),
  );
  const a = preflightTemplateAssembly(within);
  assertRefused(a, 'duplicate-tags');
  assert.deepEqual(a.reasons, ['duplicate-tags']);
  assert.deepEqual(a.duplicateTags, ['recipient']);

  const across = baseInput();
  across.xmlParts['word/header1.xml'] = wrap('hdr', sdt('reference') + sdt('subject'));
  const b = preflightTemplateAssembly(across);
  assert.deepEqual(b.reasons, ['duplicate-tags']);
  assert.deepEqual(b.duplicateTags, ['subject']);

  const nested = baseInput();
  nested.xmlParts['word/document.xml'] = documentXml(
    sdt('recipient', '<w:text/>', `<w:p>${sdt('recipient')}</w:p>`) + sdt('subject'),
  );
  assert.deepEqual(preflightTemplateAssembly(nested).duplicateTags, ['recipient']);
});

test('refuse: a value key matching no master tag is unknown', () => {
  const input = baseInput();
  input.tagValues.surprise = 'x';
  input.tagValues.another = 'y';
  const result = preflightTemplateAssembly(input);
  assertRefused(result, 'unknown-tags');
  assert.deepEqual(result.reasons, ['unknown-tags']);
  assert.deepEqual(result.unknownTags, ['another', 'surprise']);
});

test('refuse: a value for a date, drop-down, multi-line or rich control is unsupported', () => {
  const types = {
    date: '<w:date/>',
    drop: '<w:dropDownList/>',
    multi: '<w:text w:multiLine="1"/>',
    rich: '',
  };
  for (const [tag, typeXml] of Object.entries(types)) {
    const input = baseInput();
    input.xmlParts['word/document.xml'] = documentXml(
      sdt('recipient') + sdt('subject') + sdt(tag, typeXml),
    );
    // Not addressed: a tagged control is still a field of the template, so it is required.
    const unaddressed = preflightTemplateAssembly(input);
    assertRefused(unaddressed, 'unsupported-control');
    assert.deepEqual(unaddressed.reasons, ['unsupported-control'], tag);
    assert.deepEqual(unaddressed.unsupportedTags, [tag]);
    assert.deepEqual(unaddressed.missingTags, []);

    input.tagValues[tag] = 'value';
    const result = preflightTemplateAssembly(input);
    assertRefused(result, 'unsupported-control');
    assert.deepEqual(result.reasons, ['unsupported-control'], tag);
    assert.deepEqual(result.unsupportedTags, [tag]);
    assert.deepEqual(result.unknownTags, []);
  }
});

test('refuse: a master whose only tagged controls are not plain never allows an empty plan', () => {
  for (const typeXml of ['', '<w:richText/>', '<w:date/>', '<w:text w:multiLine="true"/>']) {
    for (const tagValues of [{}, { field: 'value' }]) {
      const input = baseInput({ tagValues });
      input.xmlParts['word/document.xml'] = documentXml(sdt('field', typeXml));
      input.xmlParts['word/header1.xml'] = wrap('hdr', '');
      input.xmlParts['word/footer1.xml'] = wrap('ftr', '');
      const result = preflightTemplateAssembly(input);
      assertRefused(result, 'unsupported-control');
      assert.deepEqual(result.reasons, ['unsupported-control'], typeXml);
      assert.deepEqual(result.unsupportedTags, ['field']);
    }
  }
  // Still listed when the values are not an object at all.
  const input = baseInput({ tagValues: null });
  input.xmlParts['word/header1.xml'] = wrap('hdr', sdt('stamp', '<w:date/>'));
  const result = preflightTemplateAssembly(input);
  assertRefused(result, 'tag-values-invalid', 'unsupported-control');
  assert.deepEqual(result.unsupportedTags, ['stamp']);
});

test('refuse: part names with an empty or dot segment cannot alias a checked part', () => {
  const aliases = [
    './word/vbaData.xml',
    'word/./vbaData.xml',
    'word//vbaData.xml',
    './word/embeddings/oleObject1.bin',
    './word/document.xml',
    'word/document.xml/',
    'word/media/.',
    '.',
  ];
  for (const name of aliases) {
    const input = baseInput();
    input.parts.push({ name, size: 10 });
    const result = preflightTemplateAssembly(input);
    assertRefused(result, 'package-unsafe-path');
    assert.deepEqual(result.reasons, ['package-unsafe-path'], name);
  }
  // An alias does not stand in for a required part either.
  const input = baseInput();
  input.parts = input.parts.map((part) =>
    part.name === 'word/document.xml' ? { ...part, name: './word/document.xml' } : part,
  );
  assertRefused(preflightTemplateAssembly(input), 'package-unsafe-path', 'package-malformed');
  // A dot inside a segment is an ordinary name.
  const dotted = baseInput();
  dotted.parts.push({ name: 'word/_rels/.hidden.rels', size: 10 });
  dotted.xmlParts['word/_rels/.hidden.rels'] = RELS_XML;
  assert.equal(preflightTemplateAssembly(dotted).decision, 'allow');
});

test('refuse: non-enumerable tag values are validated like any other', () => {
  const hide = (input, key, value) =>
    Object.defineProperty(input.tagValues, key, { value, enumerable: false });
  const cases = [
    [42, 'tag-values-invalid'],
    ['a\nb', 'tag-value-not-single-line'],
    ['a\u0000b', 'tag-value-not-single-line'],
    ['x'.repeat(MAX_TAG_VALUE_LENGTH + 1), 'tag-value-too-long'],
  ];
  for (const [value, code] of cases) {
    const input = baseInput();
    delete input.tagValues.subject;
    hide(input, 'subject', value);
    const result = preflightTemplateAssembly(input);
    assertRefused(result, code);
    assert.deepEqual(result.reasons, [code]);
  }
  const stray = baseInput();
  hide(stray, 'stray', 'value');
  const unknown = preflightTemplateAssembly(stray);
  assertRefused(unknown, 'unknown-tags');
  assert.deepEqual(unknown.unknownTags, ['stray']);

  // A valid non-enumerable value is an ordinary value, and symbol keys still refuse.
  const valid = baseInput();
  delete valid.tagValues.subject;
  hide(valid, 'subject', 'Hidden but valid');
  const allowed = preflightTemplateAssembly(valid);
  assert.equal(allowed.decision, 'allow');
  assert.equal(allowed.plan.find((step) => step.tag === 'subject').value, 'Hidden but valid');
  Object.defineProperty(valid.tagValues, Symbol('extra'), { value: 'v', enumerable: false });
  assertRefused(preflightTemplateAssembly(valid), 'tag-values-invalid');
});

test('refuse: non-enumerable XML parts are scanned like any other', () => {
  const hide = (input, name, xml) => {
    delete input.xmlParts[name];
    Object.defineProperty(input.xmlParts, name, { value: xml, enumerable: false });
  };
  const broken = baseInput();
  hide(broken, 'word/document.xml', '<w:document><w:body><w:sdt></w:body></w:document>');
  broken.tagValues = { reference: 'REF-0001', 'page-note': '' };
  const malformed = preflightTemplateAssembly(broken);
  assertRefused(malformed, 'package-malformed');
  assert.deepEqual(malformed.reasons, ['package-malformed']);

  const twin = baseInput();
  hide(twin, 'word/header1.xml', wrap('hdr', sdt('recipient')));
  delete twin.tagValues.reference;
  const duplicate = preflightTemplateAssembly(twin);
  assertRefused(duplicate, 'duplicate-tags');
  assert.deepEqual(duplicate.duplicateTags, ['recipient']);

  const macro = baseInput();
  hide(macro, '[Content_Types].xml', CONTENT_TYPES.replace('template.main', 'macroEnabled.main'));
  assertRefused(preflightTemplateAssembly(macro), 'package-macros-or-embedded');

  const plain = baseInput();
  hide(plain, 'word/document.xml', plain.xmlParts['word/document.xml']);
  assert.equal(preflightTemplateAssembly(plain).decision, 'allow');
});

test('refuse: a scanned part that is empty or has no root element', () => {
  const texts = ['', '  \n ', 'this is not xml at all', '<?xml version="1.0"?>'];
  for (const name of ['word/document.xml', 'word/header1.xml', 'word/footer1.xml']) {
    for (const text of texts) {
      const input = baseInput();
      input.xmlParts[name] = text;
      const result = preflightTemplateAssembly(input);
      assertRefused(result, 'package-malformed');
      assert.ok(!result.reasons.includes('no-tagged-controls'), `${name}: ${text}`);
    }
  }
});

test('refuse: mixed-case header and footer part names are scanned', () => {
  const input = baseInput();
  input.parts.push({ name: 'word/Header2.xml', size: 10 }, { name: 'WORD/FOOTER2.XML', size: 10 });
  input.xmlParts['word/Header2.xml'] = wrap('hdr', sdt('recipient'));
  input.xmlParts['WORD/FOOTER2.XML'] = wrap('ftr', '<w:sdt>');
  const result = preflightTemplateAssembly(input);
  assertRefused(result, 'duplicate-tags', 'package-malformed');
  assert.deepEqual(result.duplicateTags, ['recipient']);

  // Listed in the inventory without XML, it would hide its tags: refused as for any header.
  const hidden = baseInput();
  hidden.parts.push({ name: 'word/Header2.xml', size: 10 });
  assertRefused(preflightTemplateAssembly(hidden), 'package-malformed');

  const fine = baseInput();
  fine.parts.push({ name: 'word/Header2.xml', size: 10 });
  fine.xmlParts['word/Header2.xml'] = wrap('hdr', sdt('second-header'));
  fine.tagValues['second-header'] = 'x';
  const allowed = preflightTemplateAssembly(fine);
  assert.equal(allowed.decision, 'allow');
  assert.equal(allowed.plan.find((step) => step.tag === 'second-header').part, 'word/Header2.xml');
});

test('refuse: a supplied content types part that is not a string', () => {
  for (const value of [null, 7, {}, ['<Types/>'], undefined]) {
    const input = baseInput();
    input.xmlParts['[Content_Types].xml'] = value;
    const result = preflightTemplateAssembly(input);
    assertRefused(result, 'package-malformed');
    assert.deepEqual(result.reasons, ['package-malformed']);
  }
  const absent = baseInput();
  delete absent.xmlParts['[Content_Types].xml'];
  const absentResult = preflightTemplateAssembly(absent);
  assertRefused(absentResult, 'package-malformed');
  assert.deepEqual(absentResult.reasons, ['package-malformed']);
});

test('refuse: a malformed scanned part does not also report no tagged controls', () => {
  const input = baseInput({ tagValues: {} });
  input.xmlParts['word/document.xml'] = '<w:document><w:body><w:sdt></w:body></w:document>';
  input.xmlParts['word/header1.xml'] = wrap('hdr', '');
  input.xmlParts['word/footer1.xml'] = wrap('ftr', '');
  const result = preflightTemplateAssembly(input);
  assertRefused(result, 'package-malformed');
  assert.deepEqual(result.reasons, ['package-malformed']);
});

test('refuse: values that are not single-line XML text', () => {
  const bad = [
    'a\nb',
    'a\rb',
    'a\tb',
    'a\u0000b',
    'a\u000bb',
    'a\u001fb',
    'a\ufffeb',
    'a\uffffb',
    'a\ud800',
    '\udc00b',
    'a\ud800\ud800\udc00',
  ];
  for (const value of bad) {
    const input = baseInput();
    input.tagValues.subject = value;
    const result = preflightTemplateAssembly(input);
    assertRefused(result, 'tag-value-not-single-line');
    assert.deepEqual(result.reasons, ['tag-value-not-single-line'], JSON.stringify(value));
  }
});

test('refuse: a value over the length limit', () => {
  const input = baseInput();
  input.tagValues.subject = 'x'.repeat(MAX_TAG_VALUE_LENGTH + 1);
  const result = preflightTemplateAssembly(input);
  assertRefused(result, 'tag-value-too-long');
  assert.deepEqual(result.reasons, ['tag-value-too-long']);
});

test('refuse: invalid tag values', () => {
  class Values {
    constructor() {
      Object.assign(this, baseInput().tagValues);
    }
  }
  const notObjects = [undefined, null, 'recipient', 3, ['a', 'b'], new Values(), new Map()];
  for (const tagValues of notObjects) {
    const result = preflightTemplateAssembly(baseInput({ tagValues }));
    assertRefused(result, 'tag-values-invalid');
    assert.deepEqual(result.reasons, ['tag-values-invalid']);
    assert.deepEqual(result.missingTags, []);
  }

  for (const value of [null, 5, true, ['x'], { text: 'x' }, undefined]) {
    const input = baseInput();
    input.tagValues.subject = value;
    const result = preflightTemplateAssembly(input);
    assertRefused(result, 'tag-values-invalid');
    assert.deepEqual(result.reasons, ['tag-values-invalid']);
  }

  const symbolKeyed = baseInput();
  symbolKeyed.tagValues[Symbol('hidden')] = 'x';
  assertRefused(preflightTemplateAssembly(symbolKeyed), 'tag-values-invalid');
});

test('refuse: a master with no tagged controls', () => {
  const input = baseInput({ tagValues: {} });
  input.xmlParts['word/document.xml'] = documentXml(INERT_BODY + sdt(null));
  input.xmlParts['word/header1.xml'] = wrap('hdr', '<w:p/>');
  input.xmlParts['word/footer1.xml'] = wrap('ftr', '<w:p/>');
  const result = preflightTemplateAssembly(input);
  assertRefused(result, 'no-tagged-controls');
  assert.deepEqual(result.reasons, ['no-tagged-controls']);
});

test('refuse: several problems are reported together, sorted and unique', () => {
  const input = baseInput({
    requested: { ...PIN, sha256: 'nope' },
    observed: { ref: 'templates/other-master.dotx', versionId: 'v6', sha256: 'c'.repeat(64) },
  });
  input.parts.push(
    { name: 'word/vbaProject.bin', size: 1 },
    { name: 'word/vbaData.xml', size: 1 },
    { name: '../evil.xml', size: 1 },
    { name: '/abs.xml', size: 1 },
  );
  input.parts = input.parts.filter((p) => p.name !== '_rels/.rels');
  input.xmlParts['word/document.xml'] = documentXml(
    sdt('recipient') +
      sdt('recipient') +
      sdt('subject') +
      sdt('when', '<w:date/>') +
      sdt('unfilled'),
  );
  input.tagValues = {
    recipient: 'line one\nline two',
    subject: 'y'.repeat(MAX_TAG_VALUE_LENGTH + 1),
    reference: 9,
    when: 'tomorrow',
    stray: 'z',
  };
  const result = preflightTemplateAssembly(input);
  assert.deepEqual(result, {
    decision: 'refuse',
    reasons: [
      'duplicate-tags',
      'master-hash-mismatch',
      'master-pin-incomplete',
      'master-ref-mismatch',
      'master-version-stale',
      'missing-tags',
      'package-macros-or-embedded',
      'package-malformed',
      'package-unsafe-path',
      'tag-value-not-single-line',
      'tag-value-too-long',
      'tag-values-invalid',
      'unknown-tags',
      'unsupported-control',
    ],
    missingTags: ['page-note', 'unfilled'],
    duplicateTags: ['recipient'],
    unknownTags: ['stray'],
    unsupportedTags: ['when'],
    plan: null,
  });
});

test('untagged controls, bookmarks, REF fields, tables and plain footers do not affect the decision', () => {
  const plain = preflightTemplateAssembly(baseInput());
  const input = baseInput();
  input.xmlParts['word/document.xml'] = documentXml(
    INERT_BODY +
      sdt(null) +
      sdt(null, '<w:date/>') +
      sdt('recipient') +
      INERT_BODY +
      sdt('subject'),
  );
  input.xmlParts['word/footer1.xml'] = wrap(
    'ftr',
    `<w:p><w:r><w:t>Page</w:t></w:r></w:p>${sdt(null)}${sdt('page-note')}`,
  );
  input.parts.push({ name: 'word/footer2.xml', size: 300 });
  input.xmlParts['word/footer2.xml'] = wrap('ftr', '<w:p><w:r><w:t>Confidential</w:t></w:r></w:p>');
  assert.deepEqual(preflightTemplateAssembly(input), plain);
});

test('parts outside document, header and footer are not scanned for controls', () => {
  const input = baseInput();
  input.parts.push(
    { name: 'word/glossary/document.xml', size: 200 },
    { name: 'word/footnotes.xml', size: 200 },
    { name: 'word/headers/header1.xml', size: 200 },
  );
  input.xmlParts['word/glossary/document.xml'] = documentXml(sdt('recipient'));
  input.xmlParts['word/footnotes.xml'] =
    '<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>';
  input.xmlParts['word/headers/header1.xml'] = wrap('hdr', sdt('ignored-control'));
  assert.equal(preflightTemplateAssembly(input).decision, 'allow');
});

test('prototype-named keys neither match nor pollute', () => {
  // Inherited names are not values: `constructor` and `toString` tags stay missing.
  const master = baseInput();
  master.xmlParts['word/document.xml'] = documentXml(
    sdt('recipient') + sdt('subject') + sdt('constructor') + sdt('toString') + sdt('__proto__'),
  );
  const missing = preflightTemplateAssembly(master);
  assert.deepEqual(missing.reasons, ['missing-tags']);
  assert.deepEqual(missing.missingTags, ['__proto__', 'constructor', 'toString']);

  // Own keys with those names are ordinary values.
  master.tagValues = JSON.parse(
    JSON.stringify(master.tagValues).replace(
      /}$/,
      ',"constructor":"c","toString":"t","__proto__":"p"}',
    ),
  );
  const filled = preflightTemplateAssembly(master);
  assert.equal(filled.decision, 'allow');
  assert.deepEqual(
    filled.plan.filter((p) => ['__proto__', 'constructor', 'toString'].includes(p.tag)),
    [
      { tag: '__proto__', part: 'word/document.xml', value: 'p' },
      { tag: 'constructor', part: 'word/document.xml', value: 'c' },
      { tag: 'toString', part: 'word/document.xml', value: 't' },
    ],
  );

  // And as unknown keys they are reported, not silently matched.
  const unknown = baseInput();
  unknown.tagValues = JSON.parse(
    JSON.stringify(unknown.tagValues).replace(/}$/, ',"__proto__":"p","hasOwnProperty":"h"}'),
  );
  assert.deepEqual(preflightTemplateAssembly(unknown).unknownTags, ['__proto__', 'hasOwnProperty']);
  assert.equal({}.p, undefined);
  assert.equal(Object.hasOwn({}, 'hasOwnProperty'), false);

  // xmlParts lookups ignore inherited keys as well.
  const inherited = baseInput();
  inherited.xmlParts = Object.create(inherited.xmlParts);
  assertRefused(preflightTemplateAssembly(inherited), 'package-malformed');
});

test('missing or wrong-typed top-level input refuses without throwing', () => {
  for (const input of [undefined, null, 'x', 5, [], {}]) {
    const result = preflightTemplateAssembly(input);
    assertRefused(
      result,
      'master-pin-incomplete',
      'master-unreadable',
      'package-malformed',
      'tag-values-invalid',
    );
    assert.deepEqual(result.missingTags, []);
    assert.deepEqual(result.duplicateTags, []);
    assert.deepEqual(result.unknownTags, []);
    assert.deepEqual(result.unsupportedTags, []);
  }
  for (const requested of [undefined, null, 'pin', []]) {
    assertRefused(preflightTemplateAssembly(baseInput({ requested })), 'master-pin-incomplete');
  }
});

test('fail closed: stale, mismatched, unreadable, macro, unsafe or duplicate never allows', () => {
  const blockers = [
    (i) => (i.observed.versionId = 'v6'),
    (i) => (i.observed.sha256 = 'd'.repeat(64)),
    (i) => (i.observed = null),
    (i) => i.parts.push({ name: 'word/vbaProject.bin', size: 1 }),
    (i) => i.parts.push({ name: '_xmlsignatures/sig1.xml', size: 1 }),
    (i) => i.parts.push({ name: 'a/../b.xml', size: 1 }),
    (i) => (i.xmlParts['word/footer1.xml'] = wrap('ftr', sdt('page-note') + sdt('recipient'))),
  ];
  for (const [index, apply] of blockers.entries()) {
    const input = baseInput();
    apply(input);
    const result = preflightTemplateAssembly(input);
    assert.equal(result.decision, 'refuse', `blocker ${index}`);
    assert.equal(result.plan, null);
    assert.ok(result.reasons.length > 0);
  }
});

test('supplied values never appear in reasons or tag lists', () => {
  const secret = 'SENSITIVE-VALUE-93175';
  const input = baseInput({ observed: { ...PIN, versionId: 'v8' } });
  input.xmlParts['word/document.xml'] = documentXml(
    sdt('recipient') + sdt('subject') + sdt('when', '<w:date/>') + sdt('unfilled'),
  );
  input.tagValues = {
    recipient: `${secret}\n`,
    subject: secret.repeat(200),
    reference: secret,
    when: secret,
    stray: secret,
    nested: { inner: secret },
  };
  const result = preflightTemplateAssembly(input);
  assert.equal(result.decision, 'refuse');
  assert.ok(!JSON.stringify(result).includes(secret));
  for (const reason of result.reasons) assert.ok(PREFLIGHT_REASONS.includes(reason), reason);
});

test('pure: deep-frozen inputs are accepted, unchanged, and give the same result twice', () => {
  for (const make of [
    () => baseInput(),
    () => {
      const input = baseInput({ observed: null });
      input.parts.push({ name: '../evil.xml', size: 1 });
      input.tagValues.stray = 'a\tb';
      return input;
    },
  ]) {
    const input = deepFreeze(make());
    const snapshot = structuredClone(input);
    const first = preflightTemplateAssembly(input);
    const second = preflightTemplateAssembly(input);
    assert.deepEqual(input, snapshot);
    assert.deepEqual(first, second);
  }
  const xml = Object.freeze([documentXml(sdt('a'))]);
  assert.deepEqual(collectContentControlTags(xml[0]), collectContentControlTags(xml[0]));
});

test('reason codes are fixed, sorted and unique', () => {
  assert.ok(Object.isFrozen(PREFLIGHT_REASONS));
  assert.deepEqual([...PREFLIGHT_REASONS], [...new Set(PREFLIGHT_REASONS)].sort());
  assert.equal(PREFLIGHT_REASONS.length, 16);
});

test('collect: character data outside the root element is malformed', () => {
  const root = documentXml(sdt('t'));
  const bare =
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>';
  const cases = {
    'text before the root': `junk${root}`,
    'text after the root': `${root}junk`,
    'text before a bare root': `junk${bare}`,
    'text after a bare root': `${bare}junk`,
    'text between the declaration and the root': root.replace('?>\n', '?>\njunk'),
    'text after a trailing comment': `${root}<!-- note -->junk`,
    'an entity reference after the root': `${root}&amp;`,
    'a BOM after the root': `${root}\uFEFF`,
    'a BOM that is not first': ` \uFEFF${root}`,
    'a doubled BOM': `\uFEFF\uFEFF${root}`,
    'a non-breaking space before the root': `\u00A0${root}`,
    'a CDATA section before the root': `<![CDATA[junk]]>${root}`,
    'a CDATA section after the root': `${root}<![CDATA[junk]]>`,
  };
  for (const [label, xml] of Object.entries(cases)) {
    assert.equal(collectContentControlTags(xml).malformed, true, label);
  }
});

test('collect: a BOM, whitespace, comments and instructions outside the root are allowed', () => {
  const root = documentXml(sdt('t'));
  const ns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const cases = {
    'a leading BOM': `\uFEFF${root}`,
    'a leading BOM on a bare root': `\uFEFF<w:document ${ns}/>`,
    'whitespace around the root': `${root.replace('?>\n', '?>\r\n\t ')} \t\r\n`,
    'comments around the root': `${root.replace('?>\n', '?>\n<!-- junk -->\n')}\n<!-- junk -->\n`,
    'an instruction after the root': `${root}\n<?audit junk?>\n`,
    'no declaration': `  <w:document ${ns}><w:body/></w:document>\n`,
  };
  for (const [label, xml] of Object.entries(cases)) {
    assert.equal(collectContentControlTags(xml).malformed, false, label);
  }
  assert.deepEqual(collectContentControlTags(`\uFEFF${root}\n`).tags, [
    { tag: 't', occurrences: 1, kind: 'plain' },
  ]);
  // Character data inside the root is still ordinary content.
  assert.equal(
    collectContentControlTags(`<w:document ${ns}>junk<w:p/>junk</w:document>`).malformed,
    false,
  );
});

test('refuse: character data outside the root of a scanned part', () => {
  for (const part of ['word/document.xml', 'word/header1.xml', 'word/footer1.xml']) {
    for (const edit of [(xml) => `junk${xml}`, (xml) => `${xml}junk`]) {
      const input = baseInput();
      input.xmlParts[part] = edit(input.xmlParts[part]);
      const result = preflightTemplateAssembly(input);
      assertRefused(result, 'package-malformed');
      assert.ok(!result.reasons.includes('no-tagged-controls'), part);
    }
  }
  const bom = baseInput();
  bom.xmlParts['word/document.xml'] = `\uFEFF${bom.xmlParts['word/document.xml']}\n`;
  assert.equal(preflightTemplateAssembly(bom).decision, 'allow');
});

test('refuse: the content types part is found whatever the case of its key', () => {
  const macro = CONTENT_TYPES.replace('template.main', 'macroEnabled.main');
  for (const key of ['[content_types].xml', '[CONTENT_TYPES].XML', '[Content_types].xml']) {
    // A case variant alone is still checked for macro content and for its type.
    const only = baseInput();
    delete only.xmlParts['[Content_Types].xml'];
    only.xmlParts[key] = macro;
    assertRefused(preflightTemplateAssembly(only), 'package-macros-or-embedded');

    const notString = baseInput();
    delete notString.xmlParts['[Content_Types].xml'];
    notString.xmlParts[key] = { macro };
    assertRefused(preflightTemplateAssembly(notString), 'package-malformed');

    const benign = baseInput();
    delete benign.xmlParts['[Content_Types].xml'];
    benign.xmlParts[key] = CONTENT_TYPES;
    assert.equal(preflightTemplateAssembly(benign).decision, 'allow', key);

    // More than one case variant is ambiguous, and every variant is still checked.
    const twin = baseInput();
    twin.xmlParts[key] = CONTENT_TYPES;
    const twinResult = preflightTemplateAssembly(twin);
    assertRefused(twinResult, 'package-malformed');
    assert.ok(!twinResult.reasons.includes('package-macros-or-embedded'), key);

    for (const [first, second] of [
      [CONTENT_TYPES, macro],
      [macro, CONTENT_TYPES],
    ]) {
      const hidden = baseInput();
      hidden.xmlParts['[Content_Types].xml'] = first;
      hidden.xmlParts[key] = second;
      assertRefused(
        preflightTemplateAssembly(hidden),
        'package-malformed',
        'package-macros-or-embedded',
      );
    }
  }

  const nonEnumerable = baseInput();
  Object.defineProperty(nonEnumerable.xmlParts, '[content_types].xml', {
    value: macro,
    enumerable: false,
  });
  assertRefused(
    preflightTemplateAssembly(nonEnumerable),
    'package-malformed',
    'package-macros-or-embedded',
  );
});

test('collect: invalid entity or character references and ]]> in text or attributes are malformed', () => {
  const bad = [
    '<w:t>&bogus;</w:t>',
    '<w:t>&nbsp;</w:t>',
    '<w:t>&AMP;</w:t>',
    '<w:t>a & b</w:t>',
    '<w:t>&amp</w:t>',
    '<w:t>a]]>b</w:t>',
    '<w:t>&#0;</w:t>',
    '<w:t>&#x0;</w:t>',
    '<w:t>&#x0B;</w:t>',
    '<w:t>&#xD800;</w:t>',
    '<w:t>&#xFFFE;</w:t>',
    '<w:t>&#x110000;</w:t>',
    '<w:t>&#X41;</w:t>',
    '<w:t>&#;</w:t>',
    '<w:t>&#x;</w:t>',
    '<w:t>&#99999999999999999999;</w:t>',
    '<w:p w:rsidR="&bogus;"/>',
    '<w:alias w:val="a & b"/>',
    '<w:p w:rsidR="&#0;"/>',
    '<w:text w:multiLine="&bogus;"/>',
  ];
  for (const snippet of bad) {
    const result = collectContentControlTags(documentXml(snippet + sdt('good')));
    assert.equal(result.malformed, true, snippet);
    assert.deepEqual(result.tags, [{ tag: 'good', occurrences: 1, kind: 'plain' }], snippet);
  }

  const good = [
    '<w:t>&amp;&lt;&gt;&quot;&apos;&#65;&#x2019;&#x1F600;</w:t>',
    '<w:p w:rsidR="a&amp;b&#65;"/>',
    '<w:t><![CDATA[&bogus; -- ]]>ok</w:t>',
  ];
  for (const snippet of good) {
    const result = collectContentControlTags(documentXml(snippet + sdt('good')));
    assert.equal(result.malformed, false, snippet);
    assert.deepEqual(result.tags, [{ tag: 'good', occurrences: 1, kind: 'plain' }], snippet);
  }
});

test('collect: invalid comment syntax is malformed', () => {
  for (const xml of [
    documentXml(`<!-- a -- b -->${sdt('good')}`),
    `<!-- a -- b -->${documentXml(sdt('good'))}`,
    `${documentXml(sdt('good'))}<!-- a -- b -->`,
    documentXml(`<!-- a --->${sdt('good')}`),
    documentXml(`<!----->${sdt('good')}`),
    documentXml(`<!-->${sdt('good')}`),
    documentXml(`<!--->${sdt('good')}`),
  ]) {
    assert.equal(collectContentControlTags(xml).malformed, true, xml);
  }

  for (const comment of ['<!---->', '<!-- a - b -->', '<!-- - -->']) {
    const result = collectContentControlTags(documentXml(comment + sdt('good')));
    assert.equal(result.malformed, false, comment);
    assert.deepEqual(result.tags, [{ tag: 'good', occurrences: 1, kind: 'plain' }], comment);
  }
});

test('collect: invalid processing instructions and XML declarations are malformed', () => {
  const bare =
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>';
  const bad = [
    documentXml(`<??>${sdt('good')}`),
    documentXml(`<? pi?>${sdt('good')}`),
    documentXml(`<?pi=1?>${sdt('good')}`),
    documentXml(`<?pi:ns data?>${sdt('good')}`),
    `<?XML version="1.0"?>${bare}`,
    `<?xml?>${bare}`,
    `<?xml version="1.1"?>${bare}`,
    `<?xml version="1.0" standalone="maybe"?>${bare}`,
    `<?xml version="1.0" standalone="yes" encoding="UTF-8"?>${bare}`,
    ` <?xml version="1.0"?>${bare}`,
    `<!-- c --><?xml version="1.0"?>${bare}`,
    `<?xml version="1.0"?><?xml version="1.0"?>${bare}`,
    documentXml(`<?xml version="1.0"?>${sdt('good')}`),
    `${documentXml(sdt('good'))}<?xml version="1.0"?>`,
  ];
  for (const xml of bad) {
    assert.equal(collectContentControlTags(xml).malformed, true, xml);
  }

  const good = [
    documentXml(`<?pi?>${sdt('good')}`),
    documentXml(`<?xml-stylesheet type="text/xsl" href="a.xsl"?>${sdt('good')}`),
    `\uFEFF<?xml version='1.0' encoding='UTF-8' standalone='no'?>${bare}`,
  ];
  for (const xml of good) {
    assert.equal(collectContentControlTags(xml).malformed, false, xml);
  }
});

test('collect: forbidden XML 1.0 characters, invalid QNames and non-XML whitespace are malformed', () => {
  const badChars = ['\u0000', '\u000B', '\u000C', '\uFFFE', '\uFFFF', '\uD800', '\uDC00'];
  for (const ch of badChars) {
    const label = JSON.stringify(ch);
    assert.equal(
      collectContentControlTags(documentXml(`<w:t>a${ch}b</w:t>`)).malformed,
      true,
      `text ${label}`,
    );
    assert.equal(
      collectContentControlTags(documentXml(`<!-- a${ch}b -->`)).malformed,
      true,
      `comment ${label}`,
    );
    assert.equal(
      collectContentControlTags(documentXml(`<w:t><![CDATA[a${ch}b]]></w:t>`)).malformed,
      true,
      `cdata ${label}`,
    );
    assert.equal(
      collectContentControlTags(documentXml(`<w:p w:rsidR="a${ch}b"/>`)).malformed,
      true,
      `attr ${label}`,
    );
  }

  const badNames = [
    '<1bad/>',
    '<-bad/>',
    '<a:b:c/>',
    '<:a/>',
    '<a:/>',
    '<w:p 1="x"/>',
    '<w:p a:b:c="x"/>',
    '<w:p a$b="x"/>',
    '<w:p\u00A0w:rsidR="1"/>',
  ];
  for (const snippet of badNames) {
    assert.equal(collectContentControlTags(documentXml(snippet)).malformed, true, snippet);
  }
});

test('refuse: malformed XML text, comments, attributes, PIs or control chars in any scanned part', () => {
  const badSnippets = [
    '<w:t>&bogus;</w:t>',
    '<!-- a -- b -->',
    '<w:p w:rsidR="&bogus;"/>',
    '<w:t>a]]>b</w:t>',
    '<w:t>a\u0000b</w:t>',
    '<?xml version="1.0"?>',
  ];
  for (const part of ['word/document.xml', 'word/header1.xml', 'word/footer1.xml']) {
    for (const snippet of badSnippets) {
      const input = baseInput();
      input.xmlParts[part] = input.xmlParts[part].replace('</w:', `${snippet}</w:`);
      const result = preflightTemplateAssembly(input);
      assertRefused(result, 'package-malformed');
      assert.deepEqual(
        result.reasons,
        ['package-malformed'],
        `${part}: ${JSON.stringify(snippet)}`,
      );
    }
  }

  const valid = baseInput();
  valid.xmlParts['word/document.xml'] = documentXml(
    `${INERT_BODY}<w:p><w:r><w:t>&#x2019;</w:t></w:r></w:p><!-- a - b -->${sdt('recipient')}${sdt('subject')}`,
  );
  assert.equal(preflightTemplateAssembly(valid).decision, 'allow');
});

test('refuse: malformed [Content_Types].xml is rejected', () => {
  const ctNs = 'http://schemas.openxmlformats.org/package/2006/content-types';
  const bad = [
    'not XML',
    '',
    '   \n\t ',
    '<?xml version="1.0"?>',
    `<Types xmlns="${ctNs}"><Override PartName="/word/document.xml" ContentType="a/b">`,
    `<Types xmlns="${ctNs}"><!-- a -- b --></Types>`,
    `<Types xmlns="${ctNs}"><Override PartName="/a" ContentType="&bogus;"/></Types>`,
    `<!DOCTYPE Types><Types xmlns="${ctNs}"/>`,
    `<Other xmlns="${ctNs}"/>`,
    '<Types/>',
    '<Types xmlns="http://example.com/other"/>',
    `<Types xmlns="${ctNs}"><Unknown Extension="xml" ContentType="application/xml"/></Types>`,
    `<Types xmlns="${ctNs}"><Default ContentType="application/xml"/></Types>`,
    `<Types xmlns="${ctNs}"><Default Extension="xml"/></Types>`,
    `<Types xmlns="${ctNs}"><Default Extension="   " ContentType="application/xml"/></Types>`,
    `<Types xmlns="${ctNs}"><Override PartName="/word/document.xml"/></Types>`,
    `<Types xmlns="${ctNs}"><Override ContentType="application/xml"/></Types>`,
    `<Types xmlns="${ctNs}"><Override PartName="/word/document.xml" ContentType="  "/></Types>`,
    `<Types xmlns="${ctNs}"><Override PartName="/a" ContentType="x/y"><Default Extension="z" ContentType="a/b"/></Override></Types>`,
    `<Types xmlns="${ctNs}">stray text</Types>`,
    `<Types xmlns="${ctNs}"><Override PartName="/a" ContentType="x/y">text</Override></Types>`,
    `<Types xmlns="${ctNs}"><![CDATA[text]]></Types>`,
    `<ct:Types xmlns:ct="${ctNs}"><ct:Override ct:PartName="/a" ct:ContentType="x/y"/></ct:Types>`,
  ];
  for (const xml of bad) {
    const input = baseInput();
    input.xmlParts['[Content_Types].xml'] = xml;
    const result = preflightTemplateAssembly(input);
    assertRefused(result, 'package-malformed');
    assert.deepEqual(result.reasons, ['package-malformed'], JSON.stringify(xml));
  }

  // Lowercase key variant with malformed content is also refused.
  const lower = baseInput();
  delete lower.xmlParts['[Content_Types].xml'];
  lower.xmlParts['[content_types].xml'] = 'not XML';
  assertRefused(preflightTemplateAssembly(lower), 'package-malformed');

  // Malformed XML containing a macro marker reports both reasons.
  const both = baseInput();
  both.xmlParts['[Content_Types].xml'] = 'not XML macroEnabled';
  assertRefused(preflightTemplateAssembly(both), 'package-malformed', 'package-macros-or-embedded');

  // Entity/character-ref-encoded macro marker inside valid ContentType is still detected.
  const encodedMacro = baseInput();
  encodedMacro.xmlParts['[Content_Types].xml'] = CONTENT_TYPES.replace(
    'template.main',
    'macro&#69;nabled.main',
  );
  assertRefused(preflightTemplateAssembly(encodedMacro), 'package-macros-or-embedded');

  // Valid prefixed [Content_Types].xml with Default, Override, whitespace and comments is allowed.
  const prefixed = baseInput();
  prefixed.xmlParts['[Content_Types].xml'] =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<ct:Types xmlns:ct="${ctNs}">\n` +
    '  <!-- defaults and overrides -->\n' +
    '  <ct:Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n' +
    '  <ct:Default Extension="xml" ContentType="application/xml"/>\n' +
    '  <ct:Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml"/>\n' +
    '</ct:Types>';
  assert.equal(preflightTemplateAssembly(prefixed).decision, 'allow');
});

test('collect and preflight: namespace-aware WordprocessingML discovery', () => {
  const transitional = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const strict = 'http://purl.oclc.org/ooxml/wordprocessingml/main';

  const makeSdt = (p, ap, tag, typeXml = `<${p}text/>`) =>
    `<${p}sdt><${p}sdtPr><${p}tag ${ap}val="${tag}"/>${typeXml}</${p}sdtPr><${p}sdtContent><${p}p/></${p}sdtContent></${p}sdt>`;

  // Alternate prefix `wml`.
  const altDoc =
    `<?xml version="1.0"?><wml:document xmlns:wml="${transitional}"><wml:body>` +
    makeSdt('wml:', 'wml:', 'recipient') +
    makeSdt('wml:', 'wml:', 'subject') +
    '</wml:body></wml:document>';
  assert.deepEqual(collectContentControlTags(altDoc), {
    tags: [
      { tag: 'recipient', occurrences: 1, kind: 'plain' },
      { tag: 'subject', occurrences: 1, kind: 'plain' },
    ],
    malformed: false,
  });
  const altInput = baseInput();
  altInput.xmlParts['word/document.xml'] = altDoc;
  assert.equal(preflightTemplateAssembly(altInput).decision, 'allow');

  // Alternate prefix hides a duplicate or unsupported control -> refused.
  const altDup = baseInput();
  altDup.xmlParts['word/header1.xml'] =
    `<wml:hdr xmlns:wml="${transitional}">` +
    makeSdt('wml:', 'wml:', 'reference') +
    makeSdt('wml:', 'wml:', 'recipient') +
    '</wml:hdr>';
  assertRefused(preflightTemplateAssembly(altDup), 'duplicate-tags');
  assert.deepEqual(preflightTemplateAssembly(altDup).duplicateTags, ['recipient']);

  const altUnsupported = baseInput();
  altUnsupported.xmlParts['word/document.xml'] =
    `<wml:document xmlns:wml="${transitional}"><wml:body>` +
    makeSdt('wml:', 'wml:', 'recipient') +
    makeSdt('wml:', 'wml:', 'subject', '<wml:text wml:multiLine="1"/>') +
    '</wml:body></wml:document>';
  assertRefused(preflightTemplateAssembly(altUnsupported), 'unsupported-control');
  assert.deepEqual(preflightTemplateAssembly(altUnsupported).unsupportedTags, ['subject']);

  const altDate = collectContentControlTags(
    `<wml:document xmlns:wml="${transitional}"><wml:body>` +
      makeSdt('wml:', 'wml:', 'when', '<wml:date/>') +
      makeSdt('wml:', 'wml:', 'body', '') +
      '</wml:body></wml:document>',
  );
  assert.deepEqual(altDate, {
    tags: [
      { tag: 'body', occurrences: 1, kind: 'rich' },
      { tag: 'when', occurrences: 1, kind: 'other' },
    ],
    malformed: false,
  });

  // Default namespace with qualified attribute prefix `a`.
  const defDoc =
    `<document xmlns="${transitional}" xmlns:a="${transitional}"><body>` +
    makeSdt('', 'a:', 'recipient', '<text a:multiLine="0"/>') +
    makeSdt('', 'a:', 'subject') +
    '</body></document>';
  assert.deepEqual(collectContentControlTags(defDoc), {
    tags: [
      { tag: 'recipient', occurrences: 1, kind: 'plain' },
      { tag: 'subject', occurrences: 1, kind: 'plain' },
    ],
    malformed: false,
  });
  const defInput = baseInput();
  defInput.xmlParts['word/document.xml'] = defDoc;
  assert.equal(preflightTemplateAssembly(defInput).decision, 'allow');

  // Strict OOXML WordprocessingML namespace.
  const strictDoc =
    `<s:document xmlns:s="${strict}"><s:body>` +
    makeSdt('s:', 's:', 'recipient') +
    makeSdt('s:', 's:', 'subject') +
    '</s:body></s:document>';
  assert.deepEqual(collectContentControlTags(strictDoc), {
    tags: [
      { tag: 'recipient', occurrences: 1, kind: 'plain' },
      { tag: 'subject', occurrences: 1, kind: 'plain' },
    ],
    malformed: false,
  });
  const strictInput = baseInput();
  strictInput.xmlParts['word/document.xml'] = strictDoc;
  assert.equal(preflightTemplateAssembly(strictInput).decision, 'allow');

  const strictBad = baseInput();
  strictBad.xmlParts['word/document.xml'] =
    `<s:document xmlns:s="${strict}"><s:body>` +
    makeSdt('s:', 's:', 'recipient') +
    makeSdt('s:', 's:', 'subject', '<s:date/>') +
    '</s:body></s:document>';
  assertRefused(preflightTemplateAssembly(strictBad), 'unsupported-control');

  // Local/nested namespace declarations, default namespace unbinding, prefix shadowing, and
  // character-ref-encoded namespace URI.
  const encodedNs = transitional.replace('main', '&#109;ain');
  const scopedDoc =
    `<root xmlns="http://example.com/outer" xmlns:x="${encodedNs}">` +
    `<sdt xmlns="${transitional}" xmlns:a="${transitional}">` +
    '<sdtPr><tag a:val="default-ok"/><text/></sdtPr>' +
    '<sdtContent><other xmlns=""><tag xmlns="http://example.com/inner" val="ignored"/></other></sdtContent>' +
    '</sdt>' +
    '<x:sdt><x:sdtPr><x:tag x:val="encoded-ok"/><x:text/></x:sdtPr></x:sdt>' +
    '<shadow xmlns:x="http://example.com/other">' +
    '<x:sdt><x:sdtPr><x:tag x:val="shadowed-ignored"/><x:text/></x:sdtPr></x:sdt>' +
    '</shadow>' +
    '</root>';
  assert.deepEqual(collectContentControlTags(scopedDoc), {
    tags: [
      { tag: 'default-ok', occurrences: 1, kind: 'plain' },
      { tag: 'encoded-ok', occurrences: 1, kind: 'plain' },
    ],
    malformed: false,
  });
});

test('collect and preflight: namespace errors and wrong root elements fail closed', () => {
  const transitional = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

  const malformedCases = {
    'unqualified val on tag': `<document xmlns="${transitional}" xmlns:a="${transitional}"><sdt><sdtPr><tag val="x"/><text/></sdtPr></sdt></document>`,
    'unqualified multiLine on text': `<document xmlns="${transitional}" xmlns:a="${transitional}"><sdt><sdtPr><tag a:val="x"/><text multiLine="1"/></sdtPr></sdt></document>`,
    'unbound element prefix': '<w:document/>',
    'unbound w14 prefix': documentXml(sdt('x', '<w14:checkbox/>')),
    'unbound attribute prefix': documentXml('<w:p u:x="1"/>'),
    'duplicate expanded attribute': documentXml(
      '<w:p xmlns:a="urn:example:ns" xmlns:b="urn:example:ns" a:k="1" b:k="2"/>',
    ),
    'empty prefix binding': '<w:document xmlns:w=""/>',
    'invalid xml prefix binding': `<w:document xmlns:w="${transitional}" xmlns:xml="urn:example:bad"/>`,
    'non-xml bound to xml ns': `<w:document xmlns:w="${transitional}" xmlns:x="http://www.w3.org/XML/1998/namespace"/>`,
    'xmlns prefix declaration': `<w:document xmlns:w="${transitional}" xmlns:xmlns="urn:example:bad"/>`,
    'binding to xmlns ns': `<w:document xmlns:w="${transitional}" xmlns:x="http://www.w3.org/2000/xmlns/"/>`,
    'default ns bound to xml ns': '<document xmlns="http://www.w3.org/XML/1998/namespace"/>',
    'default ns bound to xmlns ns': '<document xmlns="http://www.w3.org/2000/xmlns/"/>',
    'element using xmlns prefix': `<w:document xmlns:w="${transitional}"><xmlns:a/></w:document>`,
  };
  for (const [label, xml] of Object.entries(malformedCases)) {
    assert.equal(collectContentControlTags(xml).malformed, true, label);
  }

  // Non-Word namespace bound to prefix `w`: not treated as Word controls, and refused in preflight.
  const notWordDoc =
    '<w:document xmlns:w="http://example.com/not-word">' +
    '<w:sdt><w:sdtPr><w:tag w:val="fake"/><w:text/></w:sdtPr></w:sdt>' +
    '</w:document>';
  assert.deepEqual(collectContentControlTags(notWordDoc), { tags: [], malformed: false });
  for (const part of ['word/document.xml', 'word/header1.xml', 'word/footer1.xml']) {
    const input = baseInput();
    input.xmlParts[part] = notWordDoc;
    assertRefused(preflightTemplateAssembly(input), 'package-malformed');
  }

  // Wrong WordprocessingML root element for document / header parts.
  const wrongDocRoot = baseInput();
  wrongDocRoot.xmlParts['word/document.xml'] = wrap('hdr', sdt('recipient') + sdt('subject'));
  assertRefused(preflightTemplateAssembly(wrongDocRoot), 'package-malformed');

  const wrongHeaderRoot = baseInput();
  wrongHeaderRoot.xmlParts['word/header1.xml'] = documentXml(sdt('reference'));
  assertRefused(preflightTemplateAssembly(wrongHeaderRoot), 'package-malformed');
});

test('collect: large and deeply nested namespace scopes unwind cleanly', () => {
  const transitional = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const strict = 'http://purl.oclc.org/ooxml/wordprocessingml/main';

  const makeWideNamespaceDoc = (count, trailing = '') => {
    const rootDecls = [];
    const children = [];
    for (let i = 0; i < count; i += 1) {
      rootDecls.push(`xmlns:p${i}="http://example.com/ns/${i}"`);
      children.push(`<p${i}:item xmlns:c="http://example.com/c" c:id="${i}"/>`);
    }
    return (
      `<w:document xmlns:w="${transitional}" ${rootDecls.join(' ')}><w:body>` +
      children.join('') +
      trailing +
      sdt('wide-ok') +
      '</w:body></w:document>'
    );
  };

  assert.deepEqual(collectContentControlTags(makeWideNamespaceDoc(8000)), {
    tags: [{ tag: 'wide-ok', occurrences: 1, kind: 'plain' }],
    malformed: false,
  });
  assert.equal(
    collectContentControlTags(makeWideNamespaceDoc(8000, '<c:leaked/>')).malformed,
    true,
  );

  const depth = 4000;
  let openChain = `<w:document xmlns:w="${transitional}">`;
  let closeChain = '';
  for (let i = 0; i < depth; i += 1) {
    openChain += `<w:p xmlns:d${i}="http://example.com/d/${i}">`;
    closeChain = `</w:p>${closeChain}`;
  }
  const deepDoc = `${openChain}${sdt('deep-ok')}${closeChain}</w:document>`;
  assert.deepEqual(collectContentControlTags(deepDoc), {
    tags: [{ tag: 'deep-ok', occurrences: 1, kind: 'plain' }],
    malformed: false,
  });
  assert.equal(
    collectContentControlTags(`${openChain}${sdt('deep-ok')}${closeChain}<d0:leaked/></w:document>`)
      .malformed,
    true,
  );

  // Self-closing declarations do not leak to following sibling elements or attributes.
  assert.equal(
    collectContentControlTags(
      `<w:document xmlns:w="${transitional}"><w:p xmlns:s="http://example.com/s"/><s:x/></w:document>`,
    ).malformed,
    true,
  );
  assert.equal(
    collectContentControlTags(
      `<w:document xmlns:w="${transitional}"><w:p xmlns:s="http://example.com/s"/><w:p s:x="1"/></w:document>`,
    ).malformed,
    true,
  );
  // Re-binding a previously unwound prefix across siblings resolves each sibling independently,
  // and using that prefix afterward without re-declaring it fails closed as element or attribute.
  const rebindDoc =
    `<w:document xmlns:w="${transitional}"><w:body>` +
    `<loc:sdt xmlns:loc="${transitional}"><loc:sdtPr><loc:tag loc:val="rebind-t"/><loc:text/></loc:sdtPr></loc:sdt>` +
    '<loc:sdt xmlns:loc="http://example.com/other"><loc:sdtPr><loc:tag loc:val="rebind-ignored"/><loc:text/></loc:sdtPr></loc:sdt>' +
    `<loc:sdt xmlns:loc="${strict}"><loc:sdtPr><loc:tag loc:val="rebind-s"/><loc:text/></loc:sdtPr></loc:sdt>` +
    '</w:body></w:document>';
  assert.deepEqual(collectContentControlTags(rebindDoc), {
    tags: [
      { tag: 'rebind-s', occurrences: 1, kind: 'plain' },
      { tag: 'rebind-t', occurrences: 1, kind: 'plain' },
    ],
    malformed: false,
  });
  assert.equal(
    collectContentControlTags(rebindDoc.replace('</w:body>', '<loc:p/></w:body>')).malformed,
    true,
  );
  assert.equal(
    collectContentControlTags(rebindDoc.replace('</w:body>', '<w:p loc:x="1"/></w:body>'))
      .malformed,
    true,
  );
  // Shadowing a parent prefix restores the parent binding after the inner child exits and
  // unbinds it again after the parent closes.
  assert.equal(
    collectContentControlTags(
      `<w:document xmlns:w="${transitional}"><w:p xmlns:x="http://example.com/a"><w:p xmlns:x="http://example.com/b"/><x:ok/></w:p><x:leaked/></w:document>`,
    ).malformed,
    true,
  );
  // Explicit xmlns:xml redeclaration on a child leaves xml:space valid on following siblings.
  assert.equal(
    collectContentControlTags(
      `<w:document xmlns:w="${transitional}"><w:p xmlns:xml="http://www.w3.org/XML/1998/namespace"/><w:t xml:space="preserve">ok</w:t></w:document>`,
    ).malformed,
    false,
  );
  // Shadowing and default-namespace unbinding restore parent bindings on element exit.
  const unwindDoc =
    `<document xmlns="${transitional}" xmlns:x="${transitional}">` +
    '<p xmlns="" xmlns:x="http://example.com/other"><x:sdt><x:sdtPr><x:tag x:val="shadowed"/><x:text/></x:sdtPr></x:sdt>' +
    '<sdt><sdtPr><tag x:val="unbound"/><text/></sdtPr></sdt></p>' +
    '<sdt><sdtPr><tag x:val="restored"/><text/></sdtPr></sdt>' +
    '<x:sdt><x:sdtPr><x:tag x:val="restored-x"/><x:text/></x:sdtPr></x:sdt>' +
    '</document>';
  assert.deepEqual(collectContentControlTags(unwindDoc), {
    tags: [
      { tag: 'restored', occurrences: 1, kind: 'plain' },
      { tag: 'restored-x', occurrences: 1, kind: 'plain' },
    ],
    malformed: false,
  });
});

test('collect and preflight: mixed Strict and Transitional markup in controls fails closed', () => {
  const transitional = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const strict = 'http://purl.oclc.org/ooxml/wordprocessingml/main';

  const wrapBoth = (body) =>
    `<w:document xmlns:w="${transitional}" xmlns:s="${strict}"><w:body>${body}</w:body></w:document>`;

  const emptyTagMalformedCases = {
    'Transitional sdt with Strict sdtPr':
      '<w:sdt><s:sdtPr><s:tag s:val="x"/><s:text/></s:sdtPr><w:sdtContent/></w:sdt>',
    'Transitional sdtPr with Strict tag':
      '<w:sdt><w:sdtPr><s:tag s:val="x"/><w:text/></w:sdtPr><w:sdtContent/></w:sdt>',
    'Transitional tag with Strict val':
      '<w:sdt><w:sdtPr><w:tag s:val="x"/><w:text/></w:sdtPr><w:sdtContent/></w:sdt>',
    'Transitional text with Strict multiLine':
      '<w:sdt><w:sdtPr><w:tag w:val="x"/><w:text s:multiLine="1"/></w:sdtPr><w:sdtContent/></w:sdt>',
    'Transitional sdtPr with Strict text':
      '<w:sdt><w:sdtPr><w:tag w:val="x"/><s:text/></w:sdtPr><w:sdtContent/></w:sdt>',
    'Transitional sdtPr with Strict date':
      '<w:sdt><w:sdtPr><w:tag w:val="x"/><s:date/></w:sdtPr><w:sdtContent/></w:sdt>',
    'Transitional sdt with Strict attribute':
      '<w:sdt s:foo="1"><w:sdtPr><w:tag w:val="x"/><w:text/></w:sdtPr><w:sdtContent/></w:sdt>',
    'Transitional sdtPr with Strict attribute':
      '<w:sdt><w:sdtPr s:foo="1"><w:tag w:val="x"/><w:text/></w:sdtPr><w:sdtContent/></w:sdt>',
    'Transitional sdtPr nested Strict element':
      '<w:sdt><w:sdtPr><w:tag w:val="x"/><w:placeholder><s:r/></w:placeholder></w:sdtPr><w:sdtContent/></w:sdt>',
    'default Transitional sdt with Strict sdtPr': `<sdt xmlns="${transitional}"><sdtPr xmlns="${strict}"><tag s:val="x"/><text/></sdtPr><sdtContent/></sdt>`,
    'Strict sdt with Transitional sdtPr':
      '<s:sdt><w:sdtPr><w:tag w:val="x"/><w:text/></w:sdtPr><s:sdtContent/></s:sdt>',
    'Strict sdtPr with Transitional tag':
      '<s:sdt><s:sdtPr><w:tag w:val="x"/><s:text/></s:sdtPr><s:sdtContent/></s:sdt>',
    'Strict tag with Transitional val':
      '<s:sdt><s:sdtPr><s:tag w:val="x"/><s:text/></s:sdtPr><s:sdtContent/></s:sdt>',
    'Strict text with Transitional multiLine':
      '<s:sdt><s:sdtPr><s:tag s:val="x"/><s:text w:multiLine="1"/></s:sdtPr><s:sdtContent/></s:sdt>',
  };

  for (const [label, body] of Object.entries(emptyTagMalformedCases)) {
    const xml = wrapBoth(body);
    assert.deepEqual(collectContentControlTags(xml), { tags: [], malformed: true }, label);
    const input = baseInput();
    input.xmlParts['word/document.xml'] = wrapBoth(sdt('recipient') + sdt('subject') + body);
    assert.deepEqual(preflightTemplateAssembly(input).reasons, ['package-malformed'], label);
  }

  const contentMalformedCases = {
    'Transitional sdt with Strict sdtContent':
      '<w:sdt><w:sdtPr><w:tag w:val="x"/><w:text/></w:sdtPr><s:sdtContent/></w:sdt>',
    'Transitional sdtContent with Strict paragraph':
      '<w:sdt><w:sdtPr><w:tag w:val="x"/><w:text/></w:sdtPr><w:sdtContent><s:p/></w:sdtContent></w:sdt>',
    'nested Strict sdt inside Transitional sdt':
      '<w:sdt><w:sdtPr><w:tag w:val="x"/><w:text/></w:sdtPr><w:sdtContent><s:sdt><s:sdtPr><s:tag s:val="y"/><s:text/></s:sdtPr></s:sdt></w:sdtContent></w:sdt>',
  };

  for (const [label, body] of Object.entries(contentMalformedCases)) {
    const xml = wrapBoth(body);
    assert.equal(collectContentControlTags(xml).malformed, true, label);
    const input = baseInput();
    input.xmlParts['word/document.xml'] = xml;
    assertRefused(preflightTemplateAssembly(input), 'package-malformed');
  }

  // Legitimate non-Word namespaces inside Transitional and Strict controls remain valid.
  const nonWordOk =
    `<w:document xmlns:w="${transitional}" xmlns:s="${strict}" ` +
    'xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" ' +
    'xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml" ' +
    'xmlns:ext="http://example.com/ext"><w:body>' +
    '<w:sdt ext:note="ok"><w:sdtPr><w:tag w:val="t-plain"/><w:text/><ext:meta ext:k="v"/></w:sdtPr>' +
    '<w:sdtContent><w:p><w:r><w:t xml:space="preserve"> hi </w:t></w:r></w:p></w:sdtContent></w:sdt>' +
    '<w:sdt><w:sdtPr><w:tag w:val="t-check"/><w14:checkbox/></w:sdtPr><w:sdtContent/></w:sdt>' +
    '<w:sdt><w:sdtPr><w:tag w:val="t-repeat"/><w15:repeatingSection/></w:sdtPr><w:sdtContent/></w:sdt>' +
    '<s:sdt ext:note="ok"><s:sdtPr><s:tag s:val="s-plain"/><s:text/><ext:meta ext:k="v"/></s:sdtPr>' +
    '<s:sdtContent><s:p><s:r><s:t xml:space="preserve"> hi </s:t></s:r></s:p></s:sdtContent></s:sdt>' +
    '</w:body></w:document>';
  assert.deepEqual(collectContentControlTags(nonWordOk), {
    tags: [
      { tag: 's-plain', occurrences: 1, kind: 'plain' },
      { tag: 't-check', occurrences: 1, kind: 'other' },
      { tag: 't-plain', occurrences: 1, kind: 'plain' },
      { tag: 't-repeat', occurrences: 1, kind: 'other' },
    ],
    malformed: false,
  });

  // Two distinct prefixes bound to the same WordprocessingML namespace are valid.
  const sameNs =
    `<w:document xmlns:w="${transitional}" xmlns:w2="${transitional}"><w:body>` +
    '<w:sdt><w2:sdtPr><w:tag w2:val="same-ns"/><w2:text w:multiLine="0"/></w2:sdtPr><w:sdtContent/></w:sdt>' +
    '</w:body></w:document>';
  assert.deepEqual(collectContentControlTags(sameNs), {
    tags: [{ tag: 'same-ns', occurrences: 1, kind: 'plain' }],
    malformed: false,
  });
});

test('refuse: duplicate Default or Override entries in [Content_Types].xml', () => {
  const ctNs = 'http://schemas.openxmlformats.org/package/2006/content-types';
  const duplicateCases = {
    'exact duplicate Default':
      `<Types xmlns="${ctNs}">` +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/></Types>',
    'case-variant duplicate Default':
      `<Types xmlns="${ctNs}">` +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Default Extension="XML" ContentType="text/xml"/></Types>',
    'entity-encoded duplicate Default':
      `<Types xmlns="${ctNs}">` +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Default Extension="&#x78;ml" ContentType="application/xml"/></Types>',
    'exact duplicate Override':
      `<Types xmlns="${ctNs}">` +
      '<Override PartName="/word/document.xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/xml"/></Types>',
    'case-variant duplicate Override':
      `<Types xmlns="${ctNs}">` +
      '<Override PartName="/word/document.xml" ContentType="application/xml"/>' +
      '<Override PartName="/WORD/Document.xml" ContentType="application/xml"/></Types>',
  };

  for (const [label, xml] of Object.entries(duplicateCases)) {
    const input = baseInput();
    input.xmlParts['[Content_Types].xml'] = xml;
    assert.deepEqual(preflightTemplateAssembly(input).reasons, ['package-malformed'], label);
  }

  // A duplicate Override with a macro marker reports both reasons.
  const dupMacro = baseInput();
  dupMacro.xmlParts['[Content_Types].xml'] =
    `<Types xmlns="${ctNs}">` +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml"/>' +
    '<Override PartName="/WORD/document.xml" ContentType="application/vnd.ms-word.template.macroEnabledTemplate.main+xml"/>' +
    '</Types>';
  assertRefused(
    preflightTemplateAssembly(dupMacro),
    'package-macros-or-embedded',
    'package-malformed',
  );

  // Distinct Default and Override entries (even when an Override path name matches a Default
  // extension) are allowed.
  const distinct = baseInput();
  distinct.xmlParts['[Content_Types].xml'] =
    `<Types xmlns="${ctNs}">` +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml"/>' +
    '<Override PartName="/xml" ContentType="application/xml"/>' +
    '</Types>';
  assert.equal(preflightTemplateAssembly(distinct).decision, 'allow');

  // An absent [Content_Types].xml is refused as malformed.
  const absent = baseInput();
  delete absent.xmlParts['[Content_Types].xml'];
  const absentResult = preflightTemplateAssembly(absent);
  assertRefused(absentResult, 'package-malformed');
  assert.deepEqual(absentResult.reasons, ['package-malformed']);
});

test('refuse: invalid OPC Override PartName and Default Extension in [Content_Types].xml', () => {
  const ctNs = 'http://schemas.openxmlformats.org/package/2006/content-types';
  const badPartNames = [
    '/../evil.xml',
    'not a part',
    'word/document.xml',
    'xml',
    '/',
    '/word//document.xml',
    '/word/document.xml/',
    '/word/./document.xml',
    '/word/document.xml.',
    '/word\\evil.xml',
    '/C:/evil.xml',
    ' /word/document.xml ',
    '/word/a b.xml',
    '/word/a?b.xml',
    '/word/a#b.xml',
    '/[Content_Types].xml',
    '/word/caf\u00e9.xml',
    '/word/a&#x85;b.xml',
    '/word/%2e%2e/evil.xml',
    '/word/a%2fb.xml',
    '/word/a%5cb.xml',
    '/word/a%00b.xml',
    '/word/a%ZZb.xml',
    '/word/a%C2%85b.xml',
    '/word/a%FFb.xml',
  ];
  for (const partName of badPartNames) {
    const input = baseInput();
    input.xmlParts['[Content_Types].xml'] =
      `<Types xmlns="${ctNs}">` +
      `<Override PartName="${partName}" ContentType="application/xml"/>` +
      '</Types>';
    const result = preflightTemplateAssembly(input);
    assertRefused(result, 'package-malformed');
    assert.deepEqual(result.reasons, ['package-malformed'], JSON.stringify(partName));
  }

  const badExtensions = [
    '../x',
    '.xml',
    '.',
    '..',
    'a.b',
    'a/b',
    'a\\b',
    'a b',
    ' xml ',
    'x?y',
    'x#y',
    'caf\u00e9',
    'xml&#x85;',
    'x%2ey',
    'x%2fy',
    'x%5cy',
    'x%00y',
    'x%ZZy',
    'x%C2%85y',
  ];
  for (const ext of badExtensions) {
    const input = baseInput();
    input.xmlParts['[Content_Types].xml'] =
      `<Types xmlns="${ctNs}">` +
      `<Default Extension="${ext}" ContentType="application/xml"/>` +
      '</Types>';
    const result = preflightTemplateAssembly(input);
    assertRefused(result, 'package-malformed');
    assert.deepEqual(result.reasons, ['package-malformed'], JSON.stringify(ext));
  }

  // Invalid PartName or Extension combined with a macro ContentType reports both reasons.
  const macroType = 'application/vnd.ms-word.template.macroEnabledTemplate.main+xml';
  const badPartMacro = baseInput();
  badPartMacro.xmlParts['[Content_Types].xml'] =
    `<Types xmlns="${ctNs}">` +
    `<Override PartName="/../evil.xml" ContentType="${macroType}"/>` +
    '</Types>';
  assertRefused(
    preflightTemplateAssembly(badPartMacro),
    'package-macros-or-embedded',
    'package-malformed',
  );

  const badExtMacro = baseInput();
  badExtMacro.xmlParts['[Content_Types].xml'] =
    `<Types xmlns="${ctNs}">` +
    `<Default Extension="../x" ContentType="${macroType}"/>` +
    '</Types>';
  assertRefused(
    preflightTemplateAssembly(badExtMacro),
    'package-macros-or-embedded',
    'package-malformed',
  );

  // Representative valid OPC Default extensions and Override part names are allowed.
  const valid = baseInput();
  valid.xmlParts['[Content_Types].xml'] =
    `<Types xmlns="${ctNs}">` +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="png" ContentType="image/png"/>' +
    '<Default Extension="jpeg" ContentType="image/jpeg"/>' +
    '<Default Extension="wmf" ContentType="image/x-wmf"/>' +
    '<Default Extension="x-1_v2~a" ContentType="application/octet-stream"/>' +
    '<Override PartName="/_rels/.rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml"/>' +
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
    '<Override PartName="/word/media/my%20image.png" ContentType="image/png"/>' +
    '<Override PartName="/word/media/caf%C3%A9.png" ContentType="image/png"/>' +
    '<Override PartName="/word/media/image..1.png" ContentType="image/png"/>' +
    '</Types>';
  assert.equal(preflightTemplateAssembly(valid).decision, 'allow');
});

test('refuse: invalid OPC inventory part names and non-integer part sizes', () => {
  const badNames = [
    'word/evil\u0000.xml',
    'word/a b.xml',
    'word/a?b.xml',
    'word/a\tb.xml',
    'word/a\nb.xml',
    'word/a\rb.xml',
    'word/a\u001fb.xml',
    'word/a\u007fb.xml',
    'word/a\u0080b.xml',
    'word/a\u0085b.xml',
    'word/a\u009fb.xml',
    'word/a#b.xml',
    'word/[bad].xml',
    '[Content_Types].xml/evil',
    'word/caf\u00e9.xml',
    'word/document.xml.',
    'word/dir./file.xml',
    'word/a%2.xml',
    'word/a%ZZ.xml',
    'word/a%00.xml',
    'word/a%2f.xml',
    'word/a%5c.xml',
    'word/%2e%2e/evil.xml',
    'word/a%C2%85.xml',
    'word/a%FF.xml',
  ];
  for (const name of badNames) {
    const input = baseInput();
    input.parts.push({ name, size: 10 });
    const result = preflightTemplateAssembly(input);
    assertRefused(result, 'package-unsafe-path');
    assert.deepEqual(result.reasons, ['package-unsafe-path'], JSON.stringify(name));
  }

  for (const size of [0.5, 1.5, -0.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const input = baseInput();
    input.parts.push({ name: 'word/styles-extra.xml', size });
    const result = preflightTemplateAssembly(input);
    assertRefused(result, 'package-malformed');
    assert.deepEqual(result.reasons, ['package-malformed'], String(size));
  }

  // Exact reproduced case: existing part with fractional size 1.5.
  const fractionalExisting = baseInput();
  fractionalExisting.parts = fractionalExisting.parts.map((part) =>
    part.name === 'word/styles.xml' ? { ...part, size: 1.5 } : part,
  );
  const fractionalResult = preflightTemplateAssembly(fractionalExisting);
  assertRefused(fractionalResult, 'package-malformed');
  assert.deepEqual(fractionalResult.reasons, ['package-malformed']);

  // Representative valid OPC inventory part names and zero-byte integer size are allowed.
  const valid = baseInput();
  valid.xmlParts['[Content_Types].xml'] = valid.xmlParts['[Content_Types].xml'].replace(
    '</Types>',
    '<Default Extension="png" ContentType="image/png"/></Types>',
  );
  valid.parts.push(
    { name: 'word/_rels/document.xml.rels', size: 120 },
    { name: 'docProps/core.xml', size: 240 },
    { name: 'word/media/my%20image.png', size: 512 },
    { name: 'word/media/caf%C3%A9.png', size: 512 },
    { name: 'word/media/item-1_v2~a.png', size: 512 },
    { name: 'word/media/empty.png', size: 0 },
  );
  valid.xmlParts['word/_rels/document.xml.rels'] = RELS_XML;
  valid.xmlParts['docProps/core.xml'] = '<coreProperties/>';
  assert.equal(preflightTemplateAssembly(valid).decision, 'allow');
});

test('refuse: missing [Content_Types].xml or uncovered inventory parts', () => {
  const ctNs = 'http://schemas.openxmlformats.org/package/2006/content-types';
  const docOverride =
    '<Override PartName="/word/document.xml" ' +
    'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml"/>';

  // Deleting the required [Content_Types].xml stream refuses.
  const missing = baseInput();
  delete missing.xmlParts['[Content_Types].xml'];
  const missingResult = preflightTemplateAssembly(missing);
  assertRefused(missingResult, 'package-malformed');
  assert.deepEqual(missingResult.reasons, ['package-malformed']);

  // Document-only Override leaves _rels/.rels, headers, footer, and styles uncovered.
  const docOnly = baseInput();
  docOnly.xmlParts['[Content_Types].xml'] =
    `<?xml version="1.0"?><Types xmlns="${ctNs}">${docOverride}</Types>`;
  const docOnlyResult = preflightTemplateAssembly(docOnly);
  assertRefused(docOnlyResult, 'package-malformed');
  assert.deepEqual(docOnlyResult.reasons, ['package-malformed']);

  // Partial coverage cases.
  const xmlOnly = baseInput();
  xmlOnly.xmlParts['[Content_Types].xml'] =
    `<Types xmlns="${ctNs}"><Default Extension="xml" ContentType="application/xml"/></Types>`;
  assert.deepEqual(preflightTemplateAssembly(xmlOnly).reasons, ['package-malformed']);

  const relsAndDoc = baseInput();
  relsAndDoc.xmlParts['[Content_Types].xml'] =
    `<Types xmlns="${ctNs}">` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    docOverride +
    '</Types>';
  assert.deepEqual(preflightTemplateAssembly(relsAndDoc).reasons, ['package-malformed']);

  const extraUncovered = baseInput();
  extraUncovered.parts.push({ name: 'word/media/logo.png', size: 10 });
  assert.deepEqual(preflightTemplateAssembly(extraUncovered).reasons, ['package-malformed']);

  // Extensionless parts are never covered by Default extensions.
  const noExtDefault = baseInput();
  noExtDefault.parts.push({ name: 'word/noext', size: 10 });
  noExtDefault.xmlParts['[Content_Types].xml'] = noExtDefault.xmlParts[
    '[Content_Types].xml'
  ].replace(
    '</Types>',
    '<Default Extension="noext" ContentType="application/octet-stream"/></Types>',
  );
  assert.deepEqual(preflightTemplateAssembly(noExtDefault).reasons, ['package-malformed']);

  const dotInParentDir = baseInput();
  dotInParentDir.parts.push({ name: 'dir.v1/noext', size: 10 });
  dotInParentDir.xmlParts['[Content_Types].xml'] = dotInParentDir.xmlParts[
    '[Content_Types].xml'
  ].replace('</Types>', '<Default Extension="v1" ContentType="application/octet-stream"/></Types>');
  assert.deepEqual(preflightTemplateAssembly(dotInParentDir).reasons, ['package-malformed']);

  // Extensionless part covered by a case-insensitive Override is allowed.
  const noExtOverride = baseInput();
  noExtOverride.parts.push({ name: 'word/noext', size: 10 });
  noExtOverride.xmlParts['[Content_Types].xml'] = noExtOverride.xmlParts[
    '[Content_Types].xml'
  ].replace(
    '</Types>',
    '<Override PartName="/WORD/NoExt" ContentType="application/octet-stream"/></Types>',
  );
  assert.equal(preflightTemplateAssembly(noExtOverride).decision, 'allow');

  // All inventory parts covered solely via mixed-case Override entries (no Defaults).
  const overridesOnly = baseInput();
  overridesOnly.xmlParts['[Content_Types].xml'] =
    `<Types xmlns="${ctNs}">` +
    '<Override PartName="/_RELS/.RELS" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Override PartName="/WORD/DOCUMENT.XML" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml"/>' +
    '<Override PartName="/WORD/HEADER1.XML" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>' +
    '<Override PartName="/WORD/FOOTER1.XML" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>' +
    '<Override PartName="/WORD/STYLES.XML" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
    '</Types>';
  assert.equal(preflightTemplateAssembly(overridesOnly).decision, 'allow');

  // Case-insensitive Default extension matching.
  const caseDefault = baseInput();
  caseDefault.parts.push({ name: 'word/media/LOGO.PNG', size: 10 });
  caseDefault.xmlParts['[Content_Types].xml'] =
    `<Types xmlns="${ctNs}">` +
    '<Default Extension="RELS" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="XML" ContentType="application/xml"/>' +
    '<Default Extension="png" ContentType="image/png"/>' +
    docOverride +
    '</Types>';
  assert.equal(preflightTemplateAssembly(caseDefault).decision, 'allow');

  // Percent-encoded part name with differing hex case covered by Override.
  const percentCase = baseInput();
  percentCase.parts.push({ name: 'word/media/caf%C3%A9.png', size: 10 });
  percentCase.xmlParts['[Content_Types].xml'] = percentCase.xmlParts['[Content_Types].xml'].replace(
    '</Types>',
    '<Override PartName="/word/media/caf%c3%a9.png" ContentType="image/png"/></Types>',
  );
  assert.equal(preflightTemplateAssembly(percentCase).decision, 'allow');

  // Combined failure: uncovered part alongside a macro ContentType reports both reasons.
  const uncoveredMacro = baseInput();
  uncoveredMacro.xmlParts['[Content_Types].xml'] =
    `<Types xmlns="${ctNs}">` +
    '<Override PartName="/word/document.xml" ' +
    'ContentType="application/vnd.ms-word.template.macroEnabledTemplate.main+xml"/>' +
    '</Types>';
  assertRefused(
    preflightTemplateAssembly(uncoveredMacro),
    'package-macros-or-embedded',
    'package-malformed',
  );
});

test('allow and refuse: case-variant OPC part names are normalized consistently', () => {
  const base = baseInput();

  // All-uppercase inventory part names with matching uppercase xmlParts keys.
  const allUpper = baseInput({
    parts: base.parts.map((part) => ({ ...part, name: part.name.toUpperCase() })),
    xmlParts: Object.fromEntries(
      Object.entries(base.xmlParts).map(([key, value]) => [key.toUpperCase(), value]),
    ),
  });
  assert.deepEqual(preflightTemplateAssembly(allUpper), {
    decision: 'allow',
    reasons: [],
    missingTags: [],
    duplicateTags: [],
    unknownTags: [],
    unsupportedTags: [],
    plan: [
      { tag: 'page-note', part: 'WORD/FOOTER1.XML', value: '' },
      { tag: 'recipient', part: 'WORD/DOCUMENT.XML', value: 'A. Example' },
      { tag: 'reference', part: 'WORD/HEADER1.XML', value: 'REF-0001' },
      { tag: 'subject', part: 'WORD/DOCUMENT.XML', value: 'Quarterly review' },
    ],
  });

  // Cross-case agreement: uppercase parts with lowercase xmlParts keys.
  const upperParts = baseInput({
    parts: base.parts.map((part) => ({ ...part, name: part.name.toUpperCase() })),
  });
  const upperPartsResult = preflightTemplateAssembly(upperParts);
  assert.equal(upperPartsResult.decision, 'allow');
  assert.deepEqual(upperPartsResult.plan, [
    { tag: 'page-note', part: 'WORD/FOOTER1.XML', value: '' },
    { tag: 'recipient', part: 'WORD/DOCUMENT.XML', value: 'A. Example' },
    { tag: 'reference', part: 'WORD/HEADER1.XML', value: 'REF-0001' },
    { tag: 'subject', part: 'WORD/DOCUMENT.XML', value: 'Quarterly review' },
  ]);

  // Cross-case agreement: lowercase parts with uppercase xmlParts keys.
  const upperXml = baseInput({
    xmlParts: Object.fromEntries(
      Object.entries(base.xmlParts).map(([key, value]) => [key.toUpperCase(), value]),
    ),
  });
  const upperXmlResult = preflightTemplateAssembly(upperXml);
  assert.equal(upperXmlResult.decision, 'allow');
  assert.deepEqual(upperXmlResult.plan, [
    { tag: 'page-note', part: 'word/footer1.xml', value: '' },
    { tag: 'recipient', part: 'word/document.xml', value: 'A. Example' },
    { tag: 'reference', part: 'word/header1.xml', value: 'REF-0001' },
    { tag: 'subject', part: 'word/document.xml', value: 'Quarterly review' },
  ]);

  // Case-variant WORD/DOCUMENT.XML with no tagged controls reports no-tagged-controls.
  const upperNoTags = baseInput({
    parts: base.parts.map((part) =>
      part.name === 'word/document.xml' ? { ...part, name: 'WORD/DOCUMENT.XML' } : part,
    ),
    tagValues: {},
  });
  delete upperNoTags.xmlParts['word/document.xml'];
  upperNoTags.xmlParts['WORD/DOCUMENT.XML'] = documentXml(INERT_BODY);
  upperNoTags.xmlParts['word/header1.xml'] = wrap('hdr', '<w:p/>');
  upperNoTags.xmlParts['word/footer1.xml'] = wrap('ftr', '<w:p/>');
  const upperNoTagsResult = preflightTemplateAssembly(upperNoTags);
  assertRefused(upperNoTagsResult, 'no-tagged-controls');
  assert.deepEqual(upperNoTagsResult.reasons, ['no-tagged-controls']);

  // Ambiguous case-variant duplicate keys in xmlParts for word/document.xml (both twins are scanned).
  const dupDoc = baseInput();
  dupDoc.xmlParts['WORD/DOCUMENT.XML'] = documentXml(sdt('recipient') + sdt('subject'));
  assert.deepEqual(preflightTemplateAssembly(dupDoc).reasons, [
    'duplicate-tags',
    'package-malformed',
  ]);

  const dupDocUnsupported = baseInput();
  dupDocUnsupported.xmlParts['WORD/DOCUMENT.XML'] = documentXml(
    sdt('recipient') + sdt('subject') + sdt('when', '<w:date/>'),
  );
  const dupDocUnsupportedResult = preflightTemplateAssembly(dupDocUnsupported);
  assertRefused(dupDocUnsupportedResult, 'package-malformed', 'unsupported-control');
  assert.deepEqual(dupDocUnsupportedResult.unsupportedTags, ['when']);

  const dupDocEmpty = baseInput({ tagValues: {} });
  dupDocEmpty.xmlParts['word/document.xml'] = documentXml('<w:p/>');
  dupDocEmpty.xmlParts['WORD/DOCUMENT.XML'] = documentXml('<w:p/>');
  dupDocEmpty.xmlParts['word/header1.xml'] = wrap('hdr', '<w:p/>');
  dupDocEmpty.xmlParts['word/footer1.xml'] = wrap('ftr', '<w:p/>');
  const dupDocEmptyResult = preflightTemplateAssembly(dupDocEmpty);
  assertRefused(dupDocEmptyResult, 'package-malformed');
  assert.ok(!dupDocEmptyResult.reasons.includes('no-tagged-controls'));

  // Ambiguous case-variant duplicate keys in xmlParts for word/header1.xml.
  const dupHeader = baseInput();
  dupHeader.xmlParts['WORD/HEADER1.XML'] = wrap('hdr', sdt('reference') + sdt('when', '<w:date/>'));
  const dupHeaderResult = preflightTemplateAssembly(dupHeader);
  assertRefused(dupHeaderResult, 'package-malformed', 'unsupported-control');
  assert.deepEqual(dupHeaderResult.unsupportedTags, ['when']);

  const dupHeaderDuplicate = baseInput();
  dupHeaderDuplicate.xmlParts['WORD/HEADER1.XML'] = wrap('hdr', sdt('recipient'));
  const dupHeaderDuplicateResult = preflightTemplateAssembly(dupHeaderDuplicate);
  assertRefused(dupHeaderDuplicateResult, 'duplicate-tags', 'package-malformed');
  assert.deepEqual(dupHeaderDuplicateResult.duplicateTags, ['recipient']);

  // Missing XML for uppercase inventory footer.
  const missingUpperFooter = baseInput();
  missingUpperFooter.parts.push({ name: 'WORD/FOOTER2.XML', size: 10 });
  assert.deepEqual(preflightTemplateAssembly(missingUpperFooter).reasons, ['package-malformed']);

  // Unlisted XML for uppercase xmlParts header.
  const unlistedUpperHeader = baseInput();
  unlistedUpperHeader.xmlParts['WORD/HEADER2.XML'] = wrap('hdr', '<w:p/>');
  assert.deepEqual(preflightTemplateAssembly(unlistedUpperHeader).reasons, ['package-malformed']);
});

test('refuse: renamed embedded objects and prohibited content types', () => {
  // Renamed embedded object covered by Override with OLE content type.
  const overrideOle = baseInput();
  overrideOle.parts.push({ name: 'word/embeddings/renamed.bin', size: 10 });
  overrideOle.xmlParts['[Content_Types].xml'] = overrideOle.xmlParts['[Content_Types].xml'].replace(
    '</Types>',
    '<Override PartName="/word/embeddings/renamed.bin" ContentType="application/vnd.ms-office.oleObject"/></Types>',
  );
  const overrideOleResult = preflightTemplateAssembly(overrideOle);
  assertRefused(overrideOleResult, 'package-macros-or-embedded');
  assert.deepEqual(overrideOleResult.reasons, ['package-macros-or-embedded']);

  // Renamed embedded object covered by Default with OLE content type.
  const defaultOle = baseInput();
  defaultOle.parts.push({ name: 'word/embeddings/renamed.bin', size: 10 });
  defaultOle.xmlParts['[Content_Types].xml'] = defaultOle.xmlParts['[Content_Types].xml'].replace(
    '</Types>',
    '<Default Extension="bin" ContentType="application/vnd.ms-office.oleObject"/></Types>',
  );
  const defaultOleResult = preflightTemplateAssembly(defaultOle);
  assertRefused(defaultOleResult, 'package-macros-or-embedded');
  assert.deepEqual(defaultOleResult.reasons, ['package-macros-or-embedded']);

  // Prohibited embedded, ActiveX, VBA, and signature content types.
  const prohibitedTypes = [
    'application/vnd.openxmlformats-officedocument.oleObject',
    'application/vnd.openxmlformats-officedocument.package',
    'application/vnd.ms-office.activeX',
    'application/vnd.ms-office.activeX+xml',
    'application/vnd.ms-word.vbaData+xml',
    'application/vnd.openxmlformats-package.digital-signature-xmlsignature+xml',
    'application/x-ole-storage',
  ];
  for (const contentType of prohibitedTypes) {
    const input = baseInput();
    input.parts.push({ name: 'word/embeddings/renamed.bin', size: 10 });
    if (contentType.endsWith('+xml')) input.xmlParts['word/embeddings/renamed.bin'] = '<root/>';
    input.xmlParts['[Content_Types].xml'] = input.xmlParts['[Content_Types].xml'].replace(
      '</Types>',
      `<Override PartName="/word/embeddings/renamed.bin" ContentType="${contentType}"/></Types>`,
    );
    const result = preflightTemplateAssembly(input);
    assertRefused(result, 'package-macros-or-embedded');
    assert.deepEqual(result.reasons, ['package-macros-or-embedded'], contentType);
  }

  // Character-ref-encoded OLE content type is still caught.
  const encodedOle = baseInput();
  encodedOle.parts.push({ name: 'word/embeddings/renamed.bin', size: 10 });
  encodedOle.xmlParts['[Content_Types].xml'] = encodedOle.xmlParts['[Content_Types].xml'].replace(
    '</Types>',
    '<Override PartName="/word/embeddings/renamed.bin" ContentType="application/vnd.ms-office.ole&#79;bject"/></Types>',
  );
  const encodedOleResult = preflightTemplateAssembly(encodedOle);
  assertRefused(encodedOleResult, 'package-macros-or-embedded');
  assert.deepEqual(encodedOleResult.reasons, ['package-macros-or-embedded']);

  // ActiveX part path is refused even with generic XML content type.
  const activeXPath = baseInput();
  activeXPath.parts.push({ name: 'word/activeX/activeX1.xml', size: 10 });
  activeXPath.xmlParts['word/activeX/activeX1.xml'] = '<ocx/>';
  const activeXResult = preflightTemplateAssembly(activeXPath);
  assertRefused(activeXResult, 'package-macros-or-embedded');
  assert.deepEqual(activeXResult.reasons, ['package-macros-or-embedded']);

  // Benign part name containing a prohibited keyword does not false-positive when ContentType is safe.
  const benignName = baseInput();
  benignName.parts.push({ name: 'word/media/digital-signature.png', size: 10 });
  benignName.xmlParts['[Content_Types].xml'] = benignName.xmlParts['[Content_Types].xml'].replace(
    '</Types>',
    '<Override PartName="/word/media/digital-signature.png" ContentType="image/png"/></Types>',
  );
  assert.equal(preflightTemplateAssembly(benignName).decision, 'allow');
});

test('refuse: missing or malformed XML in unscanned package parts', () => {
  const validFootnotes =
    '<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>';
  const validComments =
    '<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>';

  // Omitting any XML or .rels inventory part from xmlParts refuses as package-malformed.
  for (const name of ['_rels/.rels', 'word/styles.xml']) {
    const input = baseInput();
    delete input.xmlParts[name];
    assert.deepEqual(preflightTemplateAssembly(input).reasons, ['package-malformed'], name);
  }
  for (const name of ['word/footnotes.xml', 'word/comments.xml']) {
    const input = baseInput();
    input.parts.push({ name, size: 100 });
    assert.deepEqual(preflightTemplateAssembly(input).reasons, ['package-malformed'], name);
  }

  // Malformed XML values in unscanned inventory parts refuse as package-malformed.
  const badValues = ['<w:sdt>', '<w:p>&bogus;</w:p>', '', 'not xml', null];
  for (const name of [
    '_rels/.rels',
    'word/styles.xml',
    'word/footnotes.xml',
    'word/comments.xml',
  ]) {
    for (const value of badValues) {
      const input = baseInput();
      if (!input.parts.some((p) => p.name === name)) input.parts.push({ name, size: 100 });
      input.xmlParts[name] = value;
      assert.deepEqual(
        preflightTemplateAssembly(input).reasons,
        ['package-malformed'],
        `${name}: ${JSON.stringify(value)}`,
      );
    }
  }

  // Non-enumerable malformed unscanned XML part is also validated.
  const nonEnum = baseInput();
  nonEnum.parts.push({ name: 'word/footnotes.xml', size: 100 });
  Object.defineProperty(nonEnum.xmlParts, 'word/footnotes.xml', {
    value: '<w:footnotes><w:sdt>',
    enumerable: false,
  });
  assert.deepEqual(preflightTemplateAssembly(nonEnum).reasons, ['package-malformed']);

  // Valid footnotes and comments XML allow.
  const validExtra = baseInput();
  validExtra.parts.push(
    { name: 'word/footnotes.xml', size: 100 },
    { name: 'word/comments.xml', size: 100 },
  );
  validExtra.xmlParts['word/footnotes.xml'] = validFootnotes;
  validExtra.xmlParts['word/comments.xml'] = validComments;
  assert.equal(preflightTemplateAssembly(validExtra).decision, 'allow');

  // Non-.xml inventory parts with XML Content-Types (including +xml and parameters) require valid XML.
  const xmlTypedParts = [
    {
      name: 'word/media/diagram.svg',
      ctEntry: '<Default Extension="svg" ContentType="image/svg+xml"/>',
      validXml: '<svg xmlns="http://www.w3.org/2000/svg"/>',
    },
    {
      name: 'word/custom',
      ctEntry: '<Override PartName="/word/custom" ContentType="application/xml; charset=utf-8"/>',
      validXml: '<custom/>',
    },
    {
      name: 'word/note',
      ctEntry: '<Override PartName="/word/note" ContentType="text/xml"/>',
      validXml: '<note/>',
    },
    {
      name: 'word/custom.bin',
      ctEntry:
        '<Default Extension="bin" ContentType="application/octet-stream"/>' +
        '<Override PartName="/word/custom.bin" ContentType="application/xml"/>',
      validXml: '<custom/>',
    },
  ];
  for (const { name, ctEntry, validXml } of xmlTypedParts) {
    const missing = baseInput();
    missing.parts.push({ name, size: 50 });
    missing.xmlParts['[Content_Types].xml'] = missing.xmlParts['[Content_Types].xml'].replace(
      '</Types>',
      `${ctEntry}</Types>`,
    );
    assert.deepEqual(preflightTemplateAssembly(missing).reasons, ['package-malformed'], name);

    const malformed = structuredClone(missing);
    malformed.xmlParts[name] = '<unclosed>';
    assert.deepEqual(preflightTemplateAssembly(malformed).reasons, ['package-malformed'], name);

    const ok = structuredClone(missing);
    ok.xmlParts[name] = validXml;
    assert.equal(preflightTemplateAssembly(ok).decision, 'allow', name);
  }

  // An .xml part overridden to application/octet-stream still requires valid XML.
  const xmlAsOctet = baseInput();
  xmlAsOctet.parts.push({ name: 'word/opaque.xml', size: 50 });
  xmlAsOctet.xmlParts['[Content_Types].xml'] = xmlAsOctet.xmlParts['[Content_Types].xml'].replace(
    '</Types>',
    '<Override PartName="/word/opaque.xml" ContentType="application/octet-stream"/></Types>',
  );
  assert.deepEqual(preflightTemplateAssembly(xmlAsOctet).reasons, ['package-malformed']);
  xmlAsOctet.xmlParts['word/opaque.xml'] = '<opaque><broken>';
  assert.deepEqual(preflightTemplateAssembly(xmlAsOctet).reasons, ['package-malformed']);
  xmlAsOctet.xmlParts['word/opaque.xml'] = '<opaque/>';
  assert.equal(preflightTemplateAssembly(xmlAsOctet).decision, 'allow');

  // An unlisted entry in xmlParts refuses even when well-formed.
  const unlisted = baseInput();
  unlisted.xmlParts['word/footnotes.xml'] = validFootnotes;
  assert.deepEqual(preflightTemplateAssembly(unlisted).reasons, ['package-malformed']);

  // Ambiguous case-variant duplicate keys in xmlParts for an unscanned XML part refuse.
  const dupUnscanned = baseInput();
  dupUnscanned.xmlParts['WORD/STYLES.XML'] = STYLES_XML;
  assert.deepEqual(preflightTemplateAssembly(dupUnscanned).reasons, ['package-malformed']);

  // Case-insensitive match between parts and xmlParts for an unscanned XML part allows.
  const caseMatch = baseInput();
  caseMatch.parts.push({ name: 'WORD/FOOTNOTES.XML', size: 100 });
  caseMatch.xmlParts['word/footnotes.xml'] = validFootnotes;
  assert.equal(preflightTemplateAssembly(caseMatch).decision, 'allow');

  // Non-XML binary parts omitted from xmlParts still allow.
  const binary = baseInput();
  binary.parts.push(
    { name: 'word/media/logo.png', size: 100 },
    { name: 'word/embeddings/sheet1.xlsx', size: 200 },
    { name: 'word/noext', size: 50 },
  );
  binary.xmlParts['[Content_Types].xml'] = binary.xmlParts['[Content_Types].xml'].replace(
    '</Types>',
    '<Default Extension="png" ContentType="image/png"/>' +
      '<Default Extension="xlsx" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"/>' +
      '<Override PartName="/word/noext" ContentType="application/octet-stream"/></Types>',
  );
  assert.equal(preflightTemplateAssembly(binary).decision, 'allow');
});

test('collect and preflight: normalize XML attribute whitespace in tag values', () => {
  const cases = [
    ['a\nb', 'a b'],
    ['a\rb', 'a b'],
    ['a\r\nb', 'a b'],
    ['a\tb', 'a b'],
    ['a\r\n\tb', 'a  b'],
    ['a\n&amp;\tb', 'a & b'],
  ];
  for (const [raw, expected] of cases) {
    assert.deepEqual(
      collectContentControlTags(documentXml(sdt(raw))),
      { tags: [{ tag: expected, occurrences: 1, kind: 'plain' }], malformed: false },
      JSON.stringify(raw),
    );
  }

  // Duplicate detection treats whitespace-equivalent tags as identical within and across parts.
  for (const [first, second] of [
    ['a\nb', 'a b'],
    ['a\r\nb', 'a b'],
    ['a\rb', 'a\tb'],
  ]) {
    const label = `${JSON.stringify(first)} vs ${JSON.stringify(second)}`;
    assert.deepEqual(
      collectContentControlTags(documentXml(sdt(first) + sdt(second))),
      { tags: [{ tag: 'a b', occurrences: 2, kind: 'plain' }], malformed: false },
      label,
    );

    const within = baseInput();
    within.xmlParts['word/document.xml'] = documentXml(
      sdt('recipient') + sdt('subject') + sdt(first) + sdt(second),
    );
    within.tagValues['a b'] = 'v';
    const withinResult = preflightTemplateAssembly(within);
    assertRefused(withinResult, 'duplicate-tags');
    assert.deepEqual(withinResult.reasons, ['duplicate-tags'], label);
    assert.deepEqual(withinResult.duplicateTags, ['a b'], label);

    const across = baseInput();
    across.xmlParts['word/document.xml'] = documentXml(
      sdt('recipient') + sdt('subject') + sdt(first),
    );
    across.xmlParts['word/header1.xml'] = wrap('hdr', sdt('reference') + sdt(second));
    across.tagValues['a b'] = 'v';
    const acrossResult = preflightTemplateAssembly(across);
    assertRefused(acrossResult, 'duplicate-tags');
    assert.deepEqual(acrossResult.reasons, ['duplicate-tags'], label);
    assert.deepEqual(acrossResult.duplicateTags, ['a b'], label);
  }

  // Mixed control kinds across whitespace-equivalent tags merge to `other`.
  const mixedXml = documentXml(sdt('a\nb') + sdt('a\tb', '<w:date/>'));
  assert.deepEqual(collectContentControlTags(mixedXml), {
    tags: [{ tag: 'a b', occurrences: 2, kind: 'other' }],
    malformed: false,
  });
  const mixed = baseInput();
  mixed.xmlParts['word/document.xml'] = documentXml(
    sdt('recipient') + sdt('subject') + sdt('a\nb') + sdt('a\tb', '<w:date/>'),
  );
  mixed.tagValues['a b'] = 'v';
  const mixedResult = preflightTemplateAssembly(mixed);
  assertRefused(mixedResult, 'duplicate-tags', 'unsupported-control');
  assert.deepEqual(mixedResult.duplicateTags, ['a b']);
  assert.deepEqual(mixedResult.unsupportedTags, ['a b']);

  // Single control with literal LF matches normalized tagValues key; unnormalized key refuses.
  const matched = baseInput();
  matched.xmlParts['word/document.xml'] = documentXml(
    sdt('recipient') + sdt('subject') + sdt('a\nb'),
  );
  matched.tagValues['a b'] = 'normalized';
  const matchedResult = preflightTemplateAssembly(matched);
  assert.equal(matchedResult.decision, 'allow');
  assert.deepEqual(
    matchedResult.plan.find((entry) => entry.tag === 'a b'),
    { tag: 'a b', part: 'word/document.xml', value: 'normalized' },
  );

  const mismatched = baseInput();
  mismatched.xmlParts['word/document.xml'] = documentXml(
    sdt('recipient') + sdt('subject') + sdt('a\nb'),
  );
  mismatched.tagValues['a\nb'] = 'raw';
  const mismatchedResult = preflightTemplateAssembly(mismatched);
  assertRefused(mismatchedResult, 'missing-tags', 'unknown-tags');
  assert.deepEqual(mismatchedResult.reasons, ['missing-tags', 'unknown-tags']);
  assert.deepEqual(mismatchedResult.missingTags, ['a b']);
  assert.deepEqual(mismatchedResult.unknownTags, ['a\nb']);

  // Numeric whitespace character references remain rejected as malformed.
  for (const ref of ['a&#10;b', 'a&#x0A;b', 'a&#9;b']) {
    assert.equal(collectContentControlTags(documentXml(sdt(ref))).malformed, true, ref);
    const input = baseInput();
    input.xmlParts['word/document.xml'] = documentXml(sdt('recipient') + sdt('subject') + sdt(ref));
    assert.deepEqual(preflightTemplateAssembly(input).reasons, ['package-malformed'], ref);
  }
});
