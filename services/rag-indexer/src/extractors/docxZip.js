// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Cap DOCX fallback extraction by inflating ZIP entries and counting the bytes
// actually produced. Declared central-directory sizes are not trusted.

const zlib = require('node:zlib');

const LOCAL_SIG = 0x04034b50;
const CD_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const MIB = 1024 * 1024;

function limits(env = process.env) {
  const uncompressed = Number(env.RAG_DOCX_MAX_UNCOMPRESSED_BYTES);
  const entries = Number(env.RAG_DOCX_MAX_ENTRIES);
  return {
    uncompressed: uncompressed > 0 ? uncompressed : 64 * MIB,
    entries: entries > 0 ? entries : 256,
  };
}

function overLimitError(detail) {
  return {
    reason: 'docx_over_limit',
    detail,
  };
}

function inflateRawCapped(compressed, remaining) {
  if (remaining <= 0) {
    const err = new Error('DOCX skipped: inflated bytes exceed RAG_DOCX_MAX_UNCOMPRESSED_BYTES');
    err.reason = 'docx_over_limit';
    throw err;
  }
  try {
    return zlib.inflateRawSync(compressed, { maxOutputLength: remaining });
  } catch (e) {
    if (
      e &&
      (e.code === 'ERR_BUFFER_TOO_LARGE' ||
        /maxOutputLength|too large|memory/i.test(String(e.message || '')))
    ) {
      const err = new Error('DOCX skipped: inflated bytes exceed RAG_DOCX_MAX_UNCOMPRESSED_BYTES');
      err.reason = 'docx_over_limit';
      throw err;
    }
    throw e;
  }
}

function inflateEntry(method, payload, remaining) {
  if (method === 0) {
    if (payload.length > remaining) {
      const err = new Error('DOCX skipped: inflated bytes exceed RAG_DOCX_MAX_UNCOMPRESSED_BYTES');
      err.reason = 'docx_over_limit';
      throw err;
    }
    return payload.length;
  }
  if (method !== 8) {
    const err = new Error('DOCX could not be extracted');
    err.reason = 'invalid_document';
    throw err;
  }
  return inflateRawCapped(payload, remaining).length;
}

function findLocalHeaders(buf) {
  const entries = [];
  let pos = 0;
  while (pos + 30 <= buf.length) {
    const sig = buf.readUInt32LE(pos);
    if (sig === CD_SIG || sig === EOCD_SIG) break;
    if (sig !== LOCAL_SIG) {
      pos++;
      continue;
    }
    const flags = buf.readUInt16LE(pos + 6);
    const method = buf.readUInt16LE(pos + 8);
    const nameLen = buf.readUInt16LE(pos + 26);
    const extraLen = buf.readUInt16LE(pos + 28);
    const dataStart = pos + 30 + nameLen + extraLen;
    if (dataStart > buf.length) break;
    let compSize = buf.readUInt32LE(pos + 18);
    if (flags & 0x8) {
      // Data descriptor: inflate from the payload start; trailing bytes are ignored
      // only after the inflater finishes, so pass the remainder and let zlib stop.
      compSize = 0;
    }
    const dataEnd = compSize > 0 ? Math.min(buf.length, dataStart + compSize) : buf.length;
    entries.push({
      method,
      payload: buf.subarray(dataStart, dataEnd),
      next: compSize > 0 ? dataStart + compSize : dataStart,
      descriptor: Boolean(flags & 0x8),
    });
    if (compSize > 0) pos = dataStart + compSize;
    else break;
  }
  return entries;
}

function measureInflated(input, env = process.env) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const cap = limits(env);
  const entries = findLocalHeaders(buf);
  if (entries.length > cap.entries)
    return overLimitError(`${entries.length} ZIP entries > RAG_DOCX_MAX_ENTRIES ${cap.entries}`);
  let total = 0;
  for (const entry of entries) {
    const remaining = cap.uncompressed - total;
    try {
      total += inflateEntry(entry.method, entry.payload, remaining);
    } catch (e) {
      if (e && e.reason === 'docx_over_limit')
        return overLimitError(
          `inflated bytes exceed RAG_DOCX_MAX_UNCOMPRESSED_BYTES ${cap.uncompressed}`,
        );
      // Unreadable or unsupported entry: still refuse to treat the file as unlimited.
      // Fall through so a later entry cannot skip the running total; if this entry
      // cannot be measured, apply the cap by rejecting further unbounded inflation.
      return overLimitError(
        `ZIP entry could not be inflated within RAG_DOCX_MAX_UNCOMPRESSED_BYTES ${cap.uncompressed}`,
      );
    }
    if (total > cap.uncompressed)
      return overLimitError(
        `${total} inflated bytes > RAG_DOCX_MAX_UNCOMPRESSED_BYTES ${cap.uncompressed}`,
      );
  }
  return null;
}

function overLimit(input, env = process.env) {
  return measureInflated(input, env);
}

module.exports = { limits, overLimit, measureInflated };
