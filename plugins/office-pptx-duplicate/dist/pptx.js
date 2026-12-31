'use strict';

const { readZip, writeZip } = require('./zip.js');

const MAX_INPUT_BYTES = 8 * 1024 * 1024;
const SLIDE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide';
const NOTES_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide';
const SLIDE_CT = 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml';
const NOTES_CT = 'application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml';
const MACRO_CT = /macroEnabled|vbaProject/i;

function fail(message) {
  const err = new Error(message);
  err.name = 'PptxError';
  throw err;
}

function decodeXml(text) {
  return String(text)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function encodeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function memberMap(members) {
  const map = new Map();
  for (const m of members) map.set(m.name, m);
  return map;
}

function requireMember(map, name) {
  const m = map.get(name);
  if (!m) fail(`malformed package: missing ${name}`);
  return m;
}

function isMacroPackage(members, contentTypes) {
  if (MACRO_CT.test(contentTypes)) return true;
  return members.some((m) => /vbaProject/i.test(m.name) || /\.pptm$/i.test(m.name));
}

function parseRels(xml) {
  const rels = [];
  const re = /<Relationship\b([^>]*)\/>/g;
  let match;
  while ((match = re.exec(xml))) {
    const attrs = match[1];
    const id = /(?:^|\s)Id="([^"]+)"/.exec(attrs);
    const type = /(?:^|\s)Type="([^"]+)"/.exec(attrs);
    const target = /(?:^|\s)Target="([^"]+)"/.exec(attrs);
    if (id && type && target) rels.push({ id: id[1], type: type[1], target: target[1] });
  }
  return rels;
}

function renderRels(rels) {
  const body = rels
    .map((r) => `<Relationship Id="${r.id}" Type="${r.type}" Target="${r.target}"/>`)
    .join('');
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    body +
    '</Relationships>'
  );
}

function resolveTarget(baseDir, target) {
  if (target.startsWith('/')) return target.slice(1);
  const parts = `${baseDir}/${target}`.split('/');
  const out = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

function nextNumericName(existing, prefix, suffix) {
  let max = 0;
  const re = new RegExp(`^${prefix}(\\d+)${suffix.replace('.', '\\.')}$`);
  for (const name of existing) {
    const m = re.exec(name);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

function nextRelId(rels) {
  let max = 0;
  for (const r of rels) {
    const m = /^rId(\d+)$/.exec(r.id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

function nextSldId(presentationXml) {
  let max = 255;
  const re = /<p:sldId\b[^>]*\bid="(\d+)"/g;
  let match;
  while ((match = re.exec(presentationXml))) max = Math.max(max, Number(match[1]));
  return max + 1;
}

function slideOrder(presentationXml, rels) {
  const order = [];
  const re = /<p:sldId\b([^>]*)\/>/g;
  let match;
  while ((match = re.exec(presentationXml))) {
    const rid = /\br:id="([^"]+)"/.exec(match[1]);
    if (!rid) fail('malformed package: slide id is missing a relationship');
    const rel = rels.find((r) => r.id === rid[1]);
    if (!rel) fail('malformed package: slide relationship is missing');
    order.push({
      sldId: match[0],
      rel,
      part: resolveTarget('ppt', rel.target),
    });
  }
  if (!order.length) fail('malformed package: presentation has no slides');
  return order;
}

function replaceSlideText(xml, replacements) {
  let next = xml;
  for (const item of replacements) {
    const find = item.find;
    const text = item.text;
    if (!find) fail('replacement find must be a non-empty string');
    const encodedFind = encodeXml(find);
    const encodedText = encodeXml(text);
    if (next.includes(`>${encodedFind}<`) || next.includes(`>${find}<`)) {
      next = next.split(`>${encodedFind}<`).join(`>${encodedText}<`);
      if (encodedFind !== find) next = next.split(`>${find}<`).join(`>${encodedText}<`);
      continue;
    }
    const decoded = decodeXml(next.replace(/<[^>]+>/g, ''));
    if (!decoded.includes(find) && !next.includes(find) && !next.includes(encodedFind)) {
      fail(`replacement text was not found on the copied slide: ${find}`);
    }
    next = next.split(encodedFind).join(encodedText);
  }
  return next;
}

function collectShapeTexts(xml) {
  const shapes = [];
  const re = /<p:sp\b[\s\S]*?<\/p:sp>/g;
  let match;
  while ((match = re.exec(xml))) {
    const block = match[0];
    const ext = /<a:ext\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/.exec(block) ||
      /<a:ext\b[^>]*\bcy="(\d+)"[^>]*\bcx="(\d+)"/.exec(block);
    let cx = 0;
    let cy = 0;
    if (ext) {
      if (block.includes(`cx="${ext[1]}"`)) {
        cx = Number(ext[1]);
        cy = Number(ext[2]);
      } else {
        cy = Number(ext[1]);
        cx = Number(ext[2]);
      }
    }
    const szMatch = /<a:rPr\b[^>]*\bsz="(\d+)"/.exec(block) || /<a:defRPr\b[^>]*\bsz="(\d+)"/.exec(block);
    const sz = szMatch ? Number(szMatch[1]) : 1800;
    const texts = [];
    const tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g;
    let tMatch;
    while ((tMatch = tRe.exec(block))) texts.push(decodeXml(tMatch[1]));
    shapes.push({ cx, cy, sz, text: texts.join('') });
  }
  return shapes;
}

function checkFit(xml) {
  const issues = [];
  for (const shape of collectShapeTexts(xml)) {
    if (!shape.text) continue;
    if (!shape.cx || !shape.cy) continue;
    const fontPt = Math.max(shape.sz / 100, 1);
    const widthIn = shape.cx / 914400;
    const heightIn = shape.cy / 914400;
    const charWidthIn = (fontPt * 0.5) / 72;
    const lineHeightIn = (fontPt * 1.2) / 72;
    const charsPerLine = Math.max(1, Math.floor(widthIn / charWidthIn));
    const maxLines = Math.max(1, Math.floor(heightIn / lineHeightIn));
    const lines = Math.ceil(shape.text.length / charsPerLine);
    if (lines > maxLines) {
      issues.push({
        text: shape.text.slice(0, 80),
        lines,
        maxLines,
        charsPerLine,
      });
    }
  }
  return {
    ok: issues.length === 0,
    method: 'shape-geometry',
    limitation:
      'The hub render service accepts Mermaid and HTML, not PPTX. Fit is estimated from shape geometry and font size.',
    issues,
  };
}

function addContentType(xml, partName, contentType) {
  if (xml.includes(`PartName="${partName}"`)) return xml;
  return xml.replace(
    '</Types>',
    `<Override PartName="${partName}" ContentType="${contentType}"/></Types>`,
  );
}

function duplicateSlides(input, opts = {}) {
  if (!Buffer.isBuffer(input)) fail('malformed package: expected PPTX bytes');
  if (input.length <= 0 || input.length > (opts.maxInputBytes ?? MAX_INPUT_BYTES)) {
    fail('package is empty or larger than 8 MiB');
  }
  const slideIndex = Number(opts.slide);
  const copies = opts.copies === undefined ? 2 : Number(opts.copies);
  const replacements = Array.isArray(opts.replacements) ? opts.replacements : [];
  if (!Number.isInteger(slideIndex) || slideIndex < 1) fail('slide must be a 1-based index');
  if (!Number.isInteger(copies) || copies < 1 || copies > 4) fail('copies must be between 1 and 4');

  const members = readZip(input);
  const map = memberMap(members);
  const contentTypes = requireMember(map, '[Content_Types].xml').data.toString('utf8');
  if (isMacroPackage(members, contentTypes)) fail('macro-enabled presentations are refused');
  if (![...map.keys()].some((n) => n === 'ppt/presentation.xml')) {
    fail('malformed package: not a PPTX presentation');
  }

  let presentation = requireMember(map, 'ppt/presentation.xml').data.toString('utf8');
  const presRelsMember = requireMember(map, 'ppt/_rels/presentation.xml.rels');
  const presRels = parseRels(presRelsMember.data.toString('utf8'));
  const order = slideOrder(presentation, presRels);
  if (slideIndex > order.length) fail('slide index is out of range');
  const source = order[slideIndex - 1];
  const sourceXml = requireMember(map, source.part).data.toString('utf8');
  const sourceRelsName = source.part.replace(/slides\/(slide\d+\.xml)$/, 'slides/_rels/$1.rels');
  const sourceRels = map.has(sourceRelsName)
    ? parseRels(map.get(sourceRelsName).data.toString('utf8'))
    : [];

  const names = new Set(map.keys());
  let typesXml = contentTypes;
  const newSlideParts = [];
  let insertAfter = source.sldId;
  let sldId = nextSldId(presentation);
  let relNum = nextRelId(presRels);

  for (let i = 0; i < copies; i += 1) {
    const slideNum = nextNumericName(names, 'ppt/slides/slide', '.xml');
    const slidePart = `ppt/slides/slide${slideNum}.xml`;
    names.add(slidePart);
    let copyXml = replaceSlideText(sourceXml, replacements);
    const fit = checkFit(copyXml);
    if (!fit.ok) fail('replacement text does not fit the copied slide shape');

    const copyRels = [];
    for (const rel of sourceRels) {
      if (rel.type === NOTES_REL) {
        const notesSrc = resolveTarget('ppt/slides', rel.target);
        const notesNum = nextNumericName(names, 'ppt/notesSlides/notesSlide', '.xml');
        const notesPart = `ppt/notesSlides/notesSlide${notesNum}.xml`;
        names.add(notesPart);
        if (map.has(notesSrc)) {
          map.set(notesPart, { name: notesPart, data: Buffer.from(map.get(notesSrc).data) });
        }
        const notesRelsSrc = notesSrc.replace(
          /notesSlides\/(notesSlide\d+\.xml)$/,
          'notesSlides/_rels/$1.rels',
        );
        const notesRelsPart = `ppt/notesSlides/_rels/notesSlide${notesNum}.xml.rels`;
        names.add(notesRelsPart);
        let notesRels = map.has(notesRelsSrc)
          ? parseRels(map.get(notesRelsSrc).data.toString('utf8'))
          : [];
        notesRels = notesRels.map((nr) =>
          nr.type === SLIDE_REL ? { ...nr, target: `../slides/slide${slideNum}.xml` } : nr,
        );
        map.set(notesRelsPart, { name: notesRelsPart, data: Buffer.from(renderRels(notesRels), 'utf8') });
        typesXml = addContentType(typesXml, `/${notesPart}`, NOTES_CT);
        copyRels.push({
          id: rel.id,
          type: rel.type,
          target: `../notesSlides/notesSlide${notesNum}.xml`,
        });
      } else {
        copyRels.push({ ...rel });
      }
    }

    const relsPart = `ppt/slides/_rels/slide${slideNum}.xml.rels`;
    map.set(slidePart, { name: slidePart, data: Buffer.from(copyXml, 'utf8') });
    map.set(relsPart, { name: relsPart, data: Buffer.from(renderRels(copyRels), 'utf8') });
    names.add(relsPart);
    typesXml = addContentType(typesXml, `/${slidePart}`, SLIDE_CT);

    const newRelId = `rId${relNum}`;
    relNum += 1;
    presRels.push({ id: newRelId, type: SLIDE_REL, target: `slides/slide${slideNum}.xml` });
    const newSld = `<p:sldId id="${sldId}" r:id="${newRelId}"/>`;
    sldId += 1;
    presentation = presentation.replace(insertAfter, `${insertAfter}${newSld}`);
    insertAfter = newSld;
    newSlideParts.push(slidePart);
  }

  map.set('[Content_Types].xml', { name: '[Content_Types].xml', data: Buffer.from(typesXml, 'utf8') });
  map.set('ppt/presentation.xml', {
    name: 'ppt/presentation.xml',
    data: Buffer.from(presentation, 'utf8'),
  });
  map.set('ppt/_rels/presentation.xml.rels', {
    name: 'ppt/_rels/presentation.xml.rels',
    data: Buffer.from(renderRels(presRels), 'utf8'),
  });

  const outputMembers = [];
  const seen = new Set();
  for (const m of members) {
    outputMembers.push(map.get(m.name) || m);
    seen.add(m.name);
  }
  for (const [name, m] of map.entries()) {
    if (!seen.has(name)) outputMembers.push(m);
  }

  const buffer = writeZip(outputMembers);
  const lastCopy = map.get(newSlideParts[newSlideParts.length - 1]).data.toString('utf8');
  return {
    buffer,
    copiedSlides: newSlideParts,
    fit: checkFit(lastCopy),
  };
}

module.exports = {
  duplicateSlides,
  checkFit,
  MAX_INPUT_BYTES,
};
