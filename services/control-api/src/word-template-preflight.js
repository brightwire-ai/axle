// Word template assembly preflight (Batch 1): a pure decision over data the caller already holds.
//
// Given the requested master pin, the observed master identity, the part inventory of the master
// package, the XML text of its package XML parts and the structured tag values, the preflight
// returns `allow` with the tag-to-value plan, or `refuse` with fixed reason codes. It reads no file,
// opens no archive, writes nothing and never mutates its input. It only approves filling content
// controls that already exist in the master; it never proposes building a document from scratch.
//
// Every check runs, so one call reports every problem. Any reason means `refuse` and `plan: null`.

export const MAX_TAG_VALUE_LENGTH = 2000;

export const PREFLIGHT_REASONS = Object.freeze([
  'duplicate-tags',
  'master-hash-mismatch',
  'master-pin-incomplete',
  'master-ref-mismatch',
  'master-unreadable',
  'master-version-stale',
  'missing-tags',
  'no-tagged-controls',
  'package-macros-or-embedded',
  'package-malformed',
  'package-unsafe-path',
  'tag-value-not-single-line',
  'tag-value-too-long',
  'tag-values-invalid',
  'unknown-tags',
  'unsupported-control',
]);

const CONTENT_TYPES_PART = '[Content_Types].xml';
const DOCUMENT_PART = 'word/document.xml';
const REQUIRED_PARTS = Object.freeze([CONTENT_TYPES_PART, '_rels/.rels', DOCUMENT_PART]);
const REQUIRED_PART_KEYS = Object.freeze(REQUIRED_PARTS.map((name) => name.toLowerCase()));
// Part names are equivalent regardless of case, so the scanned parts are matched that way too.
const HEADER_PART_RE = /^word\/header[^/]*\.xml$/i;
const HEADER_FOOTER_RE = /^word\/(?:header|footer)[^/]*\.xml$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;

const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';
const CONTENT_TYPES_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';
const WORD_ML_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const WORD_ML_STRICT_NS = 'http://purl.oclc.org/ooxml/wordprocessingml/main';
const WORD_ML_NAMESPACES = new Set([WORD_ML_NS, WORD_ML_STRICT_NS]);
const PROHIBITED_CONTENT_TYPE_RE =
  /macroenabled|vbaproject|vbadata|oleobject|olepackage|x-ole-storage|activex|digital-signature|openxmlformats-officedocument\.package\b/i;
// RFC 3986 pchar segment (OPC part-name segment) and OPC ST_Extension (pchar without `.`).
const OPC_SEGMENT_RE = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@]|%[0-9A-Fa-f]{2})+$/;
const OPC_EXTENSION_RE = /^(?:[A-Za-z0-9\-_~!$&'()*+,;=:@]|%[0-9A-Fa-f]{2})+$/;
const XML_PART_EXTENSIONS = new Set(['xml', 'rels']);

const XML_S = '[ \\t\\r\\n]';
// XML 1.0 Fifth Edition NCName (NameStartChar / NameChar without `:`) and QName.
const NC_NAME_START =
  'A-Z_a-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF' +
  '\\u200C-\\u200D\\u2070-\\u218F\\u2C00-\\u2FEF\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD\\u{10000}-\\u{EFFFF}';
const NC_NAME_CHAR = `${NC_NAME_START}\\-.0-9\\u00B7\\u0300-\\u036F\\u203F-\\u2040`;
const NC_NAME = `[${NC_NAME_START}][${NC_NAME_CHAR}]*`;
const Q_NAME = `${NC_NAME}(?::${NC_NAME})?`;

// One start, end or empty-element tag. Attribute values must be quoted and must not hold `<`.
const TAG_RE = new RegExp(
  `<(\\/?)(${Q_NAME})((?:${XML_S}+${Q_NAME}${XML_S}*=${XML_S}*(?:"[^"<]*"|'[^'<]*'))*)${XML_S}*(\\/?)>`,
  'yu',
);
const ATTR_RE = new RegExp(`(${Q_NAME})${XML_S}*=${XML_S}*(?:"([^"]*)"|'([^']*)')`, 'gu');
const NC_NAME_RE = new RegExp(`^${NC_NAME}$`, 'u');
const XML_DECL_RE =
  /^xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.0"|'1\.0')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"[A-Za-z][A-Za-z0-9._-]*"|'[A-Za-z][A-Za-z0-9._-]*'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*$/;
const NON_PREDEFINED_ENTITY_RE = /&(?!(?:amp|lt|gt|quot|apos);)/;
const PREDEFINED_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
});
const PREDEFINED_ENTITY_NAMES = Object.freeze(['amp;', 'lt;', 'gt;', 'quot;', 'apos;']);

// Local names of the `w:sdtPr` children that make a control something other than plain or rich
// text. The prefix is ignored because checkbox and repeating-section live in later namespaces.
const OTHER_KIND_MARKERS = new Set([
  'bibliography',
  'checkbox',
  'citation',
  'comboBox',
  'date',
  'docPartList',
  'docPartObj',
  'dropDownList',
  'equation',
  'group',
  'picture',
  'repeatingSection',
  'repeatingSectionItem',
]);
const OFF_VALUES = new Set(['false', '0', 'off']);

function isXmlSpace(c) {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
}

function isValidXmlCodePoint(cp) {
  return (
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

/** True when every UTF-16 code unit or surrogate pair in `value` is a legal XML 1.0 Char. */
function isXml10Text(value, allowWhitespaceControl) {
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c < 0x20) {
      if (!allowWhitespaceControl || (c !== 0x09 && c !== 0x0a && c !== 0x0d)) return false;
    } else if (c === 0xfffe || c === 0xffff) {
      return false;
    } else if (c >= 0xd800 && c <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/**
 * Validates one predefined entity reference or numeric character reference starting at `ampIndex`
 * within `text[0, end)`. Returns the index immediately after `;`, or `-1` when invalid.
 */
function validateReferenceAt(text, ampIndex, end) {
  const start = ampIndex + 1;
  if (start >= end) return -1;
  if (text.charCodeAt(start) === 0x23) {
    let i = start + 1;
    let base = 10;
    if (i < end && text.charCodeAt(i) === 0x78) {
      base = 16;
      i += 1;
    }
    const digitsStart = i;
    let cp = 0;
    while (i < end) {
      const c = text.charCodeAt(i);
      if (c === 0x3b) break;
      let digit = -1;
      if (c >= 0x30 && c <= 0x39) digit = c - 0x30;
      else if (base === 16 && c >= 0x41 && c <= 0x46) digit = c - 0x41 + 10;
      else if (base === 16 && c >= 0x61 && c <= 0x66) digit = c - 0x61 + 10;
      else return -1;
      if (cp <= 0x10ffff) cp = cp * base + digit;
      i += 1;
    }
    if (i === digitsStart || i >= end || !isValidXmlCodePoint(cp)) return -1;
    return i + 1;
  }
  for (const name of PREDEFINED_ENTITY_NAMES) {
    if (start + name.length <= end && text.startsWith(name, start)) return start + name.length;
  }
  return -1;
}

function isValidCharData(xml, start, end) {
  for (let i = start; i < end; i += 1) {
    const c = xml.charCodeAt(i);
    if (
      c === 0x5d &&
      i + 2 < end &&
      xml.charCodeAt(i + 1) === 0x5d &&
      xml.charCodeAt(i + 2) === 0x3e
    ) {
      return false;
    }
    if (c === 0x26) {
      const next = validateReferenceAt(xml, i, end);
      if (next === -1) return false;
      i = next - 1;
    }
  }
  return true;
}

function hasValidReferences(value) {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) === 0x26) {
      const next = validateReferenceAt(value, i, value.length);
      if (next === -1) return false;
      i = next - 1;
    }
  }
  return true;
}

function isValidProcessingInstruction(xml, lt, body) {
  let ws = -1;
  for (let i = 0; i < body.length; i += 1) {
    if (isXmlSpace(body.charCodeAt(i))) {
      ws = i;
      break;
    }
  }
  const target = ws === -1 ? body : body.slice(0, ws);
  if (target === 'xml') {
    const atStart = lt === 0 || (lt === 1 && xml.charCodeAt(0) === 0xfeff);
    return atStart && XML_DECL_RE.test(body);
  }
  return NC_NAME_RE.test(target) && target.toLowerCase() !== 'xml';
}

/**
 * Reads the attributes of one tag. Returns null when an attribute name repeats: not XML.
 * Also reports whether any attribute value held an invalid entity or character reference.
 */
function readAttributes(text) {
  const attrs = new Map();
  let invalidRef = false;
  ATTR_RE.lastIndex = 0;
  for (let m = ATTR_RE.exec(text); m !== null; m = ATTR_RE.exec(text)) {
    if (attrs.has(m[1])) return null;
    const value = m[2] ?? m[3];
    if (!hasValidReferences(value)) invalidRef = true;
    attrs.set(m[1], value);
  }
  return { attrs, invalidRef };
}

/**
 * Normalizes XML 1.0 attribute whitespace (CRLF, CR, LF, tab -> space) and decodes the five
 * predefined XML entities. Returns null when any other reference appears.
 */
function decodeTagValue(raw) {
  if (NON_PREDEFINED_ENTITY_RE.test(raw)) return null;
  return raw
    .replace(/\r\n|\r|\n|\t/g, ' ')
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, name) => PREDEFINED_ENTITIES[name]);
}

/**
 * Normalizes XML 1.0 attribute whitespace and decodes predefined entities and valid numeric
 * character references in a single pass.
 */
function decodeXmlRefs(raw) {
  const normalized = raw.replace(/\r\n|\r|\n|\t/g, ' ');
  return normalized.replace(
    /&(?:(amp|lt|gt|quot|apos)|#x([0-9A-Fa-f]+)|#([0-9]+));/g,
    (match, named, hex, dec) => {
      if (named) return PREDEFINED_ENTITIES[named];
      const cp = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10);
      if (!Number.isFinite(cp) || !isValidXmlCodePoint(cp)) return match;
      return String.fromCodePoint(cp);
    },
  );
}

/**
 * Restores namespace bindings recorded by `resolveElementNamespaces` on element exit.
 * Unbound prefixes are stored as `undefined` rather than deleted to avoid quadratic V8 Map
 * deletion costs; bound prefixes always hold strings.
 */
function unwindNamespaces(nsBindings, nsUndo) {
  if (nsUndo === null) return;
  for (let i = nsUndo.length - 2; i >= 0; i -= 2) {
    nsBindings.set(nsUndo[i], nsUndo[i + 1]);
  }
}

/**
 * Resolves XML Namespaces 1.0 bindings in place (recording overwritten bindings in `nsUndo`),
 * the element expanded name, and non-namespace attributes (keyed by `${nsUri}\0${localName}`).
 * Unprefixed attributes never inherit the default namespace.
 */
function resolveElementNamespaces(nsBindings, rawName, rawAttrs) {
  let nsUndo = null;
  let malformed = false;

  for (const [key, rawValue] of rawAttrs) {
    if (key === 'xmlns') {
      const uri = decodeXmlRefs(rawValue);
      if (uri === XML_NS || uri === XMLNS_NS) malformed = true;
      if (nsUndo === null) nsUndo = [];
      nsUndo.push('', nsBindings.get(''));
      nsBindings.set('', uri);
    } else if (key.startsWith('xmlns:')) {
      const prefix = key.slice(6);
      const uri = decodeXmlRefs(rawValue);
      if (prefix === 'xmlns') {
        malformed = true;
      } else if (prefix === 'xml') {
        if (uri !== XML_NS) malformed = true;
      } else if (uri === '' || uri === XML_NS || uri === XMLNS_NS) {
        malformed = true;
      } else {
        if (nsUndo === null) nsUndo = [];
        nsUndo.push(prefix, nsBindings.get(prefix));
        nsBindings.set(prefix, uri);
      }
    }
  }

  let nsUri = '';
  let local = rawName;
  const colon = rawName.indexOf(':');
  if (colon === -1) {
    nsUri = nsBindings.get('') ?? '';
  } else {
    const prefix = rawName.slice(0, colon);
    local = rawName.slice(colon + 1);
    const bound = nsBindings.get(prefix);
    if (prefix === 'xmlns' || bound === undefined) {
      malformed = true;
      nsUri = '';
    } else {
      nsUri = bound;
    }
  }

  const attrs = new Map();
  for (const [key, rawValue] of rawAttrs) {
    if (key === 'xmlns' || key.startsWith('xmlns:')) continue;
    let attrNs = '';
    let attrLocal = key;
    const attrColon = key.indexOf(':');
    if (attrColon !== -1) {
      const attrPrefix = key.slice(0, attrColon);
      attrLocal = key.slice(attrColon + 1);
      const bound = nsBindings.get(attrPrefix);
      if (attrPrefix === 'xmlns' || bound === undefined) {
        malformed = true;
        continue;
      }
      attrNs = bound;
    }
    const expandedKey = `${attrNs}\0${attrLocal}`;
    if (attrs.has(expandedKey)) {
      malformed = true;
      continue;
    }
    attrs.set(expandedKey, rawValue);
  }

  return { nsUri, local, nsUndo, attrs, malformed };
}

/**
 * Shared XML 1.0 + XML Namespaces 1.0 scanner. Calls optional handlers for text, CDATA, start
 * elements and end elements while checking well-formedness and single-root structure.
 */
function scanXml(xml, handlers = {}) {
  if (typeof xml !== 'string') return { malformed: true, root: null };

  const stack = [];
  const nsBindings = new Map([
    ['', ''],
    ['xml', XML_NS],
  ]);
  let roots = 0;
  let root = null;
  let malformed = !isXml10Text(xml, true);
  const markMalformed = () => {
    malformed = true;
  };

  let pos = 0;
  for (;;) {
    const lt = xml.indexOf('<', pos);
    const textEnd = lt === -1 ? xml.length : lt;
    if (stack.length === 0) {
      if (!isBlankOutsideRoot(xml, pos, textEnd)) malformed = true;
    } else if (!isValidCharData(xml, pos, textEnd)) {
      malformed = true;
    } else if (pos < textEnd && handlers.onText) {
      handlers.onText(stack[stack.length - 1], xml, pos, textEnd, markMalformed);
    }
    if (lt === -1) break;

    if (xml.startsWith('<!--', lt)) {
      const close = xml.indexOf('-->', lt + 4);
      if (close === -1) {
        malformed = true;
        break;
      }
      const body = xml.slice(lt + 4, close);
      if (body.includes('--') || body.endsWith('-')) malformed = true;
      pos = close + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const close = xml.indexOf(']]>', lt + 9);
      if (close === -1) {
        malformed = true;
        break;
      }
      // A CDATA section is character data, which only the root element may hold.
      if (stack.length === 0) malformed = true;
      else if (handlers.onCdata) {
        handlers.onCdata(stack[stack.length - 1], xml, lt + 9, close, markMalformed);
      }
      pos = close + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const close = xml.indexOf('?>', lt + 2);
      if (close === -1) {
        malformed = true;
        break;
      }
      if (!isValidProcessingInstruction(xml, lt, xml.slice(lt + 2, close))) malformed = true;
      pos = close + 2;
      continue;
    }

    TAG_RE.lastIndex = lt;
    const m = TAG_RE.exec(xml);
    if (m === null) {
      // Unterminated comment, CDATA or instruction, a DOCTYPE, or markup that is not a tag.
      malformed = true;
      break;
    }
    pos = TAG_RE.lastIndex;
    const [, closing, name, attrText, selfClosing] = m;

    if (closing) {
      const top = stack[stack.length - 1];
      if (selfClosing || attrText || top === undefined || top.name !== name) {
        malformed = true;
        break;
      }
      stack.pop();
      if (handlers.onEndElement) handlers.onEndElement(top, markMalformed);
      unwindNamespaces(nsBindings, top.nsUndo);
      continue;
    }

    const parsedAttrs = readAttributes(attrText);
    if (parsedAttrs === null) {
      malformed = true;
      break;
    }
    if (parsedAttrs.invalidRef) malformed = true;

    const parent = stack[stack.length - 1];
    const resolved = resolveElementNamespaces(nsBindings, name, parsedAttrs.attrs);
    if (resolved.malformed) malformed = true;

    if (parent === undefined) {
      roots += 1;
      if (roots === 1) root = { nsUri: resolved.nsUri, local: resolved.local };
    }

    const frame = {
      name,
      nsUri: resolved.nsUri,
      local: resolved.local,
      nsUndo: resolved.nsUndo,
    };
    const isSelfClosing = Boolean(selfClosing);
    if (handlers.onStartElement) {
      handlers.onStartElement(frame, parent, resolved.attrs, isSelfClosing, markMalformed);
    }
    if (isSelfClosing) {
      if (handlers.onEndElement) handlers.onEndElement(frame, markMalformed);
      unwindNamespaces(nsBindings, resolved.nsUndo);
    } else {
      stack.push(frame);
    }
  }

  // A well-formed XML part has exactly one root element.
  if (stack.length > 0 || roots !== 1) malformed = true;

  return { malformed, root };
}

/**
 * True when `xml[start, end)` may stand outside the root element: XML whitespace only, plus one
 * byte order mark as the very first character of the part.
 */
function isBlankOutsideRoot(xml, start, end) {
  for (let i = start; i < end; i += 1) {
    const c = xml.charCodeAt(i);
    if (isXmlSpace(c)) continue;
    if (c === 0xfeff && i === 0) continue;
    return false;
  }
  return true;
}

function mergeKind(previous, next) {
  if (previous === undefined || previous === next) return next;
  return 'other';
}

function otherWordNamespace(nsUri) {
  return nsUri === WORD_ML_NS ? WORD_ML_STRICT_NS : WORD_ML_NS;
}

function hasAttributeInNamespace(attrs, nsUri) {
  const prefix = `${nsUri}\0`;
  for (const key of attrs.keys()) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

function scanWordPart(xml) {
  if (typeof xml !== 'string') return { tags: [], malformed: true, root: null };

  const found = new Map();
  let tagMalformed = false;

  const record = (pr, markMalformed) => {
    if (pr.unusable || pr.tagElements > 1) {
      tagMalformed = true;
      markMalformed();
      return;
    }
    if (pr.tag === undefined || pr.tag === '') return;
    let kind = 'rich';
    if (pr.other || (pr.text && pr.multiLine)) kind = 'other';
    else if (pr.text) kind = 'plain';
    const entry = found.get(pr.tag);
    if (entry) {
      entry.occurrences += 1;
      entry.kind = mergeKind(entry.kind, kind);
    } else {
      found.set(pr.tag, { tag: pr.tag, occurrences: 1, kind });
    }
  };

  const readProperty = (pr, frame, attrs) => {
    if (frame.nsUri === pr.nsUri && frame.local === 'tag') {
      pr.tagElements += 1;
      // WordprocessingML uses attributeFormDefault="qualified"; an unqualified `val` would be
      // silently dropped instead of read, so refuse it as malformed.
      if (attrs.has('\0val')) {
        pr.unusable = true;
        return;
      }
      const raw = attrs.get(`${pr.nsUri}\0val`);
      if (raw === undefined) return;
      const value = decodeTagValue(raw);
      if (value === null) pr.unusable = true;
      else pr.tag = value;
    } else if (frame.nsUri === pr.nsUri && frame.local === 'text') {
      pr.text = true;
      if (attrs.has('\0multiLine')) {
        pr.unusable = true;
        return;
      }
      const rawMulti = attrs.get(`${pr.nsUri}\0multiLine`);
      if (rawMulti !== undefined) {
        const multi = decodeXmlRefs(rawMulti);
        if (!OFF_VALUES.has(multi)) pr.multiLine = true;
      }
    } else if (OTHER_KIND_MARKERS.has(frame.local)) {
      pr.other = true;
    }
  };

  const { malformed: xmlMalformed, root } = scanXml(xml, {
    onStartElement(frame, parent, attrs, _selfClosing, markMalformed) {
      frame.isWordSdt = WORD_ML_NAMESPACES.has(frame.nsUri) && frame.local === 'sdt';
      const parentSdtNs = parent?.sdtNsUri ?? null;
      const sdtNs = frame.isWordSdt ? frame.nsUri : parentSdtNs;
      frame.sdtNsUri = sdtNs;

      let mixedWordNs = false;
      if (parentSdtNs !== null && frame.nsUri === otherWordNamespace(parentSdtNs)) {
        mixedWordNs = true;
      }
      if (sdtNs !== null && hasAttributeInNamespace(attrs, otherWordNamespace(sdtNs))) {
        mixedWordNs = true;
      }
      if (mixedWordNs) {
        markMalformed();
        if (parent?.enclosingPr) parent.enclosingPr.unusable = true;
      }

      if (parent?.pr) {
        if (mixedWordNs) parent.pr.unusable = true;
        else readProperty(parent.pr, frame, attrs);
      }

      if (parent?.isWordSdt && frame.nsUri === parent.nsUri && frame.local === 'sdtPr') {
        if (parent.hasPr) markMalformed();
        parent.hasPr = true;
        frame.pr = {
          nsUri: frame.nsUri,
          tag: undefined,
          tagElements: 0,
          unusable: mixedWordNs || Boolean(parent.sdtMalformed),
          text: false,
          multiLine: false,
          other: false,
        };
      }
      if (frame.isWordSdt && mixedWordNs) frame.sdtMalformed = true;
      frame.enclosingPr = frame.isWordSdt ? null : (frame.pr ?? parent?.enclosingPr ?? null);
    },
    onEndElement(frame, markMalformed) {
      if (frame.pr) record(frame.pr, markMalformed);
    },
  });

  const tags = [...found.values()].sort((a, b) => byCodeUnit(a.tag, b.tag));
  return { tags, malformed: xmlMalformed || tagMalformed, root };
}

function hasControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return true;
  }
  return false;
}

function isUnreservedByte(byte) {
  return (
    (byte >= 0x41 && byte <= 0x5a) ||
    (byte >= 0x61 && byte <= 0x7a) ||
    (byte >= 0x30 && byte <= 0x39) ||
    byte === 0x2d ||
    byte === 0x2e ||
    byte === 0x5f ||
    byte === 0x7e
  );
}

/**
 * Validates percent-encoding in an OPC part-name segment or extension: rejects C0/DEL, encoded
 * slashes (ECMA-376 M1.7), encoded RFC 3986 unreserved bytes (M1.8, including `%2e`), invalid
 * UTF-8 sequences, and encoded C1 controls.
 */
function hasValidOpcPercentEncoding(value) {
  if (!value.includes('%')) return true;
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) !== 0x25) continue;
    if (i + 2 >= value.length) return false;
    const byte = Number.parseInt(value.slice(i + 1, i + 3), 16);
    if (
      Number.isNaN(byte) ||
      byte <= 0x1f ||
      byte === 0x7f ||
      byte === 0x2f ||
      byte === 0x5c ||
      isUnreservedByte(byte)
    ) {
      return false;
    }
    i += 2;
  }
  try {
    return !hasControlChar(decodeURIComponent(value));
  } catch {
    return false;
  }
}

function isValidOpcRelativePartName(name) {
  if (!isNonEmptyString(name) || /^[A-Za-z]:/.test(name) || name.includes('\\')) return false;
  for (const segment of name.split('/')) {
    if (
      segment === '' ||
      segment === '.' ||
      segment === '..' ||
      segment.endsWith('.') ||
      !OPC_SEGMENT_RE.test(segment) ||
      !hasValidOpcPercentEncoding(segment)
    ) {
      return false;
    }
  }
  return true;
}

function isValidOpcPartName(name) {
  return (
    isNonEmptyString(name) && name.startsWith('/') && isValidOpcRelativePartName(name.slice(1))
  );
}

function isValidOpcExtension(ext) {
  return isNonEmptyString(ext) && OPC_EXTENSION_RE.test(ext) && hasValidOpcPercentEncoding(ext);
}

/**
 * Validates an OPC `[Content_Types].xml` part as XML 1.0 + Namespaces 1.0 with a
 * `{CONTENT_TYPES_NS}Types` root containing only unique (case-insensitive) `Default` extensions
 * and `Override` part names with valid OPC syntax and their required unqualified non-empty
 * `ContentType`, reports whether any ContentType holds a prohibited macro, VBA, OLE, ActiveX,
 * embedded-package, or signature content type, and returns `defaults` and `overrides` Maps from
 * normalized extension or part name to decoded `ContentType` so the caller can check
 * ISO/IEC 29500-2 §10.1.2.2 (M2.4) coverage of every package part and identify XML parts.
 *
 * Unused `Override` entries (whose `PartName` is absent from `parts`) are intentionally not
 * rejected: ISO/IEC 29500-2 §10.1.2.2 (M2.4) requires every package part to be covered by a
 * `Default` or `Override`, not that every `Override` match an existing archive entry, and real
 * OOXML editors can retain benign stale overrides for omitted optional parts.
 */
function validateContentTypesXml(xml) {
  let hasProhibitedContentType = false;
  const seenDefaults = new Map();
  const seenOverrides = new Map();
  const { malformed: xmlMalformed, root } = scanXml(xml, {
    onStartElement(frame, parent, attrs, _selfClosing, markMalformed) {
      if (parent === undefined) {
        if (frame.nsUri !== CONTENT_TYPES_NS || frame.local !== 'Types') markMalformed();
        return;
      }
      if (
        parent.nsUri !== CONTENT_TYPES_NS ||
        parent.local !== 'Types' ||
        frame.nsUri !== CONTENT_TYPES_NS ||
        (frame.local !== 'Default' && frame.local !== 'Override')
      ) {
        markMalformed();
        return;
      }
      const keyAttr = frame.local === 'Default' ? '\0Extension' : '\0PartName';
      const rawKey = attrs.get(keyAttr);
      const rawType = attrs.get('\0ContentType');
      const decodedKey = typeof rawKey === 'string' ? decodeXmlRefs(rawKey) : '';
      const decodedType = typeof rawType === 'string' ? decodeXmlRefs(rawType) : '';
      const validKey =
        frame.local === 'Default'
          ? isValidOpcExtension(decodedKey)
          : isValidOpcPartName(decodedKey);
      if (!validKey || decodedType.trim().length === 0) {
        markMalformed();
      } else {
        const normalizedKey = decodedKey.toLowerCase();
        const seen = frame.local === 'Default' ? seenDefaults : seenOverrides;
        if (seen.has(normalizedKey)) markMalformed();
        else seen.set(normalizedKey, decodedType);
      }
      if (PROHIBITED_CONTENT_TYPE_RE.test(decodedType)) {
        hasProhibitedContentType = true;
      }
    },
    onText(_frame, text, start, end, markMalformed) {
      for (let i = start; i < end; i += 1) {
        if (!isXmlSpace(text.charCodeAt(i))) {
          markMalformed();
          return;
        }
      }
    },
    onCdata(_frame, _text, _start, _end, markMalformed) {
      markMalformed();
    },
  });

  return {
    malformed: xmlMalformed || root === null,
    hasProhibitedContentType,
    defaults: seenDefaults,
    overrides: seenOverrides,
  };
}

/**
 * Extracts the OPC part extension (substring after the rightmost `.` in the final path segment,
 * lowercased), or `null` when the final segment has no extension.
 */
function partExtension(name) {
  const slash = name.lastIndexOf('/');
  const segment = slash === -1 ? name : name.slice(slash + 1);
  const dot = segment.lastIndexOf('.');
  if (dot === -1 || dot === segment.length - 1) return null;
  return segment.slice(dot + 1).toLowerCase();
}

function resolvePartContentType(name, defaults, overrides) {
  const lower = name.toLowerCase();
  const override = overrides.get(`/${lower}`);
  if (override !== undefined) return override;
  const ext = partExtension(lower);
  if (ext === null) return null;
  return defaults.get(ext) ?? null;
}

function isXmlPartExtension(name) {
  const ext = partExtension(name);
  return ext !== null && XML_PART_EXTENSIONS.has(ext);
}

function isXmlContentType(contentType) {
  if (typeof contentType !== 'string') return false;
  const semi = contentType.indexOf(';');
  const mediaType = (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase();
  return mediaType === 'application/xml' || mediaType === 'text/xml' || mediaType.endsWith('+xml');
}

/**
 * Lists the tagged content controls in one Word part.
 *
 * A control is a WordprocessingML `sdt` element (Transitional or Strict namespace, regardless of
 * prefix or default namespace); its tag is `sdtPr/tag/@val` in the same namespace with XML 1.0
 * attribute whitespace normalized (CRLF, CR, LF, and tab become single spaces). A control with
 * no tag is ignored because nothing can address it. A nested control is its own control.
 * `malformed` is true when the markup cannot be scanned, when `xml` contains characters forbidden
 * by XML 1.0, when `sdt` (or any element) is unbalanced, when the text does not hold exactly one
 * root element (empty, text only, or several roots), when character data other than whitespace or
 * one leading byte order mark stands outside the root element (a CDATA section there counts as
 * character data), when character data contains `]]>` or an invalid entity/character reference,
 * when a comment contains `--` or ends with `-`, when a processing instruction or XML declaration
 * is invalid or misplaced, when an element or attribute name is not a valid XML QName or repeats
 * an attribute (including via distinct prefixes bound to the same URI), when namespace bindings or
 * prefixes violate XML Namespaces 1.0, when a Word-namespace element or attribute inside a content
 * control uses a different WordprocessingML namespace than its enclosing control, when `tag/@val`
 * or `text/@multiLine` is unqualified, when an attribute value holds an invalid entity/character
 * reference, or when a tag value holds an entity reference other than the five predefined ones.
 * Comments, processing instructions and a leading XML 1.0 declaration may stand outside the root.
 *
 * @param {string} xml
 * @returns {{ tags: { tag: string, occurrences: number, kind: 'plain' | 'rich' | 'other' }[], malformed: boolean }}
 */
export function collectContentControlTags(xml) {
  const { tags, malformed } = scanWordPart(xml);
  return { tags, malformed };
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPlainObject(value) {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

/** True when the string is free of CR, LF, tab and every character XML 1.0 forbids. */
function isSingleLineXmlText(value) {
  return isXml10Text(value, false);
}

// The package inventory uses relative ZIP entry names (no leading `/`). `[Content_Types].xml` is
// the OPC Content Types stream rather than an OPC part, so its brackets are permitted only for
// that stream name; every other entry must be a valid relative OPC part name.
function isUnsafePartName(name) {
  if (name.toLowerCase() === CONTENT_TYPES_PART.toLowerCase()) return false;
  return !isValidOpcRelativePartName(name);
}

function isScannedPartName(name) {
  return name.toLowerCase() === DOCUMENT_PART || HEADER_FOOTER_RE.test(name);
}

function byCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isMacroOrEmbeddedPart(name) {
  const lower = name.toLowerCase();
  return (
    lower.includes('vbaproject') ||
    lower === 'word/vbadata.xml' ||
    lower.includes('_xmlsignatures/') ||
    lower.startsWith('word/activex/') ||
    (lower.startsWith('word/embeddings/') && lower.includes('oleobject'))
  );
}

function sorted(values) {
  return [...new Set(values)].sort();
}

/**
 * Decides whether a pinned Word master may be filled with the given tag values.
 *
 * @param {{
 *   requested: { ref: string, versionId: string, sha256: string },
 *   observed: { ref: string, versionId: string, sha256: string } | null,
 *   parts: { name: string, size: number }[],
 *   xmlParts: { [partName: string]: string },
 *   tagValues: unknown,
 * }} input
 * @returns {{
 *   decision: 'allow' | 'refuse',
 *   reasons: string[],
 *   missingTags: string[],
 *   duplicateTags: string[],
 *   unknownTags: string[],
 *   unsupportedTags: string[],  // every tagged master control that is not plain, addressed or not
 *   plan: { tag: string, part: string, value: string }[] | null,
 * }}
 */
export function preflightTemplateAssembly(input) {
  const source = isRecord(input) ? input : {};
  const reasons = new Set();

  // 1. The requested pin.
  const requested = isRecord(source.requested) ? source.requested : {};
  if (
    !isNonEmptyString(requested.ref) ||
    !isNonEmptyString(requested.versionId) ||
    typeof requested.sha256 !== 'string' ||
    !SHA256_RE.test(requested.sha256)
  ) {
    reasons.add('master-pin-incomplete');
  }

  // 2. The observed master against the pin.
  const observed = source.observed;
  if (!isRecord(observed)) {
    reasons.add('master-unreadable');
  } else {
    if (observed.ref !== requested.ref) reasons.add('master-ref-mismatch');
    if (observed.versionId !== requested.versionId) reasons.add('master-version-stale');
    const sameHash =
      typeof observed.sha256 === 'string' && typeof requested.sha256 === 'string'
        ? observed.sha256.toLowerCase() === requested.sha256.toLowerCase()
        : observed.sha256 === requested.sha256;
    if (!sameHash) reasons.add('master-hash-mismatch');
  }

  // 3. The package inventory.
  const partByKey = new Map();
  const validPartNames = [];
  const parts = source.parts;
  if (!Array.isArray(parts) || parts.length === 0) {
    reasons.add('package-malformed');
  } else {
    for (const part of parts) {
      if (
        !isRecord(part) ||
        !isNonEmptyString(part.name) ||
        !Number.isInteger(part.size) ||
        part.size < 0
      ) {
        reasons.add('package-malformed');
        continue;
      }
      const { name } = part;
      // Part names are equivalent regardless of case, so a case-only twin is a duplicate.
      const key = name.toLowerCase();
      const unsafe = isUnsafePartName(name);
      if (partByKey.has(key) || unsafe) reasons.add('package-unsafe-path');
      else validPartNames.push(name);
      if (!partByKey.has(key)) partByKey.set(key, name);
      if (isMacroOrEmbeddedPart(name)) reasons.add('package-macros-or-embedded');
    }
    if (REQUIRED_PART_KEYS.some((key) => !partByKey.has(key))) reasons.add('package-malformed');
  }

  // Own keys are read with `Object.getOwnPropertyNames`, and each value is read once, so a
  // non-enumerable part or value is checked like any other and cannot differ between reads.
  // Group by lowercase key so OPC part-name lookups are consistently case-insensitive.
  const xmlSource = isRecord(source.xmlParts) ? source.xmlParts : {};
  const xmlPartsByKey = new Map();
  for (const name of Object.getOwnPropertyNames(xmlSource)) {
    const key = name.toLowerCase();
    const entry = { name, value: xmlSource[name] };
    const bucket = xmlPartsByKey.get(key);
    if (bucket) bucket.push(entry);
    else xmlPartsByKey.set(key, [entry]);
  }

  // `[Content_Types].xml` is required, matched case-insensitively, and must cover every valid
  // inventory part. More than one case variant is ambiguous and is refused; each one is still
  // checked, so a prohibited content type cannot hide behind a clean twin.
  const contentTypesKey = CONTENT_TYPES_PART.toLowerCase();
  const contentTypesEntries = xmlPartsByKey.get(contentTypesKey) ?? [];
  if (contentTypesEntries.length !== 1) reasons.add('package-malformed');
  let validContentTypes = null;
  for (const { value: contentTypes } of contentTypesEntries) {
    if (typeof contentTypes !== 'string') {
      reasons.add('package-malformed');
      continue;
    }
    const ct = validateContentTypesXml(contentTypes);
    if (ct.malformed) reasons.add('package-malformed');
    else if (contentTypesEntries.length === 1) validContentTypes = ct;
    if (
      ct.hasProhibitedContentType ||
      (ct.malformed && PROHIBITED_CONTENT_TYPE_RE.test(contentTypes))
    ) {
      reasons.add('package-macros-or-embedded');
    }
  }
  for (const name of validPartNames) {
    const key = name.toLowerCase();
    if (key === contentTypesKey) continue;
    const contentType =
      validContentTypes === null
        ? null
        : resolvePartContentType(name, validContentTypes.defaults, validContentTypes.overrides);
    if (validContentTypes !== null && contentType === null) {
      reasons.add('package-malformed');
    }
    if (
      !isScannedPartName(key) &&
      (isXmlPartExtension(name) || isXmlContentType(contentType)) &&
      !xmlPartsByKey.has(key)
    ) {
      reasons.add('package-malformed');
    }
  }
  for (const [key, entries] of xmlPartsByKey) {
    if (key === contentTypesKey || isScannedPartName(key)) continue;
    if (Array.isArray(parts) && !partByKey.has(key)) reasons.add('package-malformed');
    if (entries.length > 1) reasons.add('package-malformed');
    for (const { value } of entries) {
      if (typeof value !== 'string' || scanXml(value).malformed) {
        reasons.add('package-malformed');
      }
    }
  }

  // 4. The Word parts that can hold content controls.
  const documentEntries = xmlPartsByKey.get(DOCUMENT_PART) ?? [];
  const hasDocumentXml =
    documentEntries.length === 1 && typeof documentEntries[0].value === 'string';
  if (!hasDocumentXml) reasons.add('package-malformed');

  const scanEntries = [];
  for (const [key, entries] of xmlPartsByKey) {
    if (!isScannedPartName(key)) continue;
    if (entries.length > 1) reasons.add('package-malformed');
    for (const { name, value } of entries) scanEntries.push({ key, name, value });
  }
  scanEntries.sort((a, b) => byCodeUnit(a.name, b.name));

  // A header or footer in the inventory with no XML would hide its tags from the duplicate check,
  // and XML for a part the inventory does not list is not part of the package. Both fail closed.
  for (const key of partByKey.keys()) {
    if (HEADER_FOOTER_RE.test(key) && !xmlPartsByKey.has(key)) reasons.add('package-malformed');
  }

  // 6. The master tag inventory across the scanned parts.
  const master = new Map();
  let scanMalformed = false;
  for (const { key, name, value } of scanEntries) {
    if (Array.isArray(parts) && !partByKey.has(key)) reasons.add('package-malformed');
    const scan = scanWordPart(value);
    const expectedRoot =
      key === DOCUMENT_PART ? 'document' : HEADER_PART_RE.test(key) ? 'hdr' : 'ftr';
    if (
      scan.malformed ||
      scan.root === null ||
      !WORD_ML_NAMESPACES.has(scan.root.nsUri) ||
      scan.root.local !== expectedRoot
    ) {
      scanMalformed = true;
    }
    const partName = partByKey.get(key) ?? name;
    for (const { tag, occurrences, kind } of scan.tags) {
      const entry = master.get(tag);
      if (entry) {
        entry.occurrences += occurrences;
        entry.kind = mergeKind(entry.kind, kind);
      } else {
        master.set(tag, { tag, part: partName, occurrences, kind });
      }
    }
  }
  if (scanMalformed) reasons.add('package-malformed');

  const duplicateTags = [];
  for (const entry of master.values()) {
    if (entry.occurrences > 1) duplicateTags.push(entry.tag);
  }
  if (duplicateTags.length > 0) reasons.add('duplicate-tags');
  // A part that failed to scan may hold controls, so an empty inventory then proves nothing.
  if (hasDocumentXml && !scanMalformed && master.size === 0) reasons.add('no-tagged-controls');

  // 5. The tag values.
  const tagValues = source.tagValues;
  const valuesUsable = isPlainObject(tagValues);
  const values = new Map();
  if (valuesUsable) {
    for (const key of Object.getOwnPropertyNames(tagValues)) values.set(key, tagValues[key]);
  }
  if (!valuesUsable || Object.getOwnPropertySymbols(tagValues).length > 0) {
    reasons.add('tag-values-invalid');
  }
  for (const value of values.values()) {
    if (typeof value !== 'string') {
      reasons.add('tag-values-invalid');
      continue;
    }
    if (!isSingleLineXmlText(value)) reasons.add('tag-value-not-single-line');
    if (value.length > MAX_TAG_VALUE_LENGTH) reasons.add('tag-value-too-long');
  }

  // 7. Every tagged control is a field of the template, so each one that is not plain is required
  // and unsupported whether or not a value addresses it. Leaving it alone would ship its
  // placeholder, and a master with only such controls would otherwise allow an empty plan.
  const unsupportedTags = [];
  for (const entry of master.values()) {
    if (entry.kind !== 'plain') unsupportedTags.push(entry.tag);
  }

  // 8 and 9. Values against the master. Skipped when the values are not an object at all: there
  // is then nothing to compare, and `tag-values-invalid` already refuses.
  const missingTags = [];
  const unknownTags = [];
  if (valuesUsable) {
    for (const entry of master.values()) {
      if (entry.kind === 'plain' && !values.has(entry.tag)) missingTags.push(entry.tag);
    }
    for (const key of values.keys()) {
      if (!master.has(key)) unknownTags.push(key);
    }
  }
  if (unsupportedTags.length > 0) reasons.add('unsupported-control');
  if (missingTags.length > 0) reasons.add('missing-tags');
  if (unknownTags.length > 0) reasons.add('unknown-tags');

  // 10. Allow only with no reason at all.
  let plan = null;
  if (reasons.size === 0) {
    plan = [...master.values()]
      .map((entry) => ({ tag: entry.tag, part: entry.part, value: values.get(entry.tag) }))
      .sort((a, b) => byCodeUnit(a.tag, b.tag));
  }

  return {
    decision: reasons.size === 0 ? 'allow' : 'refuse',
    reasons: sorted(reasons),
    missingTags: sorted(missingTags),
    duplicateTags: sorted(duplicateTags),
    unknownTags: sorted(unknownTags),
    unsupportedTags: sorted(unsupportedTags),
    plan,
  };
}
