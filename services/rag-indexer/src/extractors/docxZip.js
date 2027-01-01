// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Read a ZIP central directory without inflating entries. The mammoth fallback uses
// the declared uncompressed sizes and entry count as a memory cap before extraction.

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EXTRA_ID = 0x0001;
const MIB = 1024 * 1024;

function limits(env = process.env) {
  const uncompressed = Number(env.RAG_DOCX_MAX_UNCOMPRESSED_BYTES);
  const entries = Number(env.RAG_DOCX_MAX_ENTRIES);
  return {
    uncompressed: uncompressed > 0 ? uncompressed : 64 * MIB,
    entries: entries > 0 ? entries : 256,
  };
}

function u16(buf, off) {
  return buf.readUInt16LE(off);
}

function u32(buf, off) {
  return buf.readUInt32LE(off);
}

function u64(buf, off) {
  const lo = buf.readUInt32LE(off);
  const hi = buf.readUInt32LE(off + 4);
  return hi * 0x1_0000_0000 + lo;
}

function findEocd(buf) {
  if (buf.length < 22) return -1;
  const min = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= min; i--) {
    if (u32(buf, i) !== EOCD_SIG) continue;
    const commentLen = u16(buf, i + 20);
    if (i + 22 + commentLen === buf.length) return i;
  }
  return -1;
}

function zip64Directory(buf, eocd) {
  const locator = eocd - 20;
  if (locator < 0 || u32(buf, locator) !== ZIP64_LOCATOR_SIG) return null;
  const zip64Off = u64(buf, locator + 8);
  if (zip64Off + 56 > buf.length || u32(buf, zip64Off) !== ZIP64_EOCD_SIG) return null;
  return {
    entries: u64(buf, zip64Off + 32),
    size: u64(buf, zip64Off + 40),
    offset: u64(buf, zip64Off + 48),
  };
}

function zip64Uncompressed(extra, declared) {
  if (declared !== 0xffffffff) return declared;
  let off = 0;
  while (off + 4 <= extra.length) {
    const id = extra.readUInt16LE(off);
    const size = extra.readUInt16LE(off + 2);
    const start = off + 4;
    if (start + size > extra.length) break;
    if (id === ZIP64_EXTRA_ID && size >= 8)
      return extra.readUInt32LE(start) + extra.readUInt32LE(start + 4) * 0x1_0000_0000;
    off = start + size;
  }
  return declared;
}

/** Declared totals from the ZIP central directory, or null when the directory cannot be read. */
function readCentralDirectory(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const eocd = findEocd(buf);
  if (eocd < 0) return null;
  let entries = u16(buf, eocd + 10);
  let size = u32(buf, eocd + 12);
  let offset = u32(buf, eocd + 16);
  if (entries === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    const zip64 = zip64Directory(buf, eocd);
    if (!zip64) return null;
    entries = zip64.entries;
    size = zip64.size;
    offset = zip64.offset;
  }
  if (offset + size > buf.length) return null;
  let totalUncompressed = 0;
  let seen = 0;
  let pos = offset;
  const end = offset + size;
  while (pos + 46 <= end) {
    if (u32(buf, pos) !== CD_SIG) return null;
    const nameLen = u16(buf, pos + 28);
    const extraLen = u16(buf, pos + 30);
    const commentLen = u16(buf, pos + 32);
    const next = pos + 46 + nameLen + extraLen + commentLen;
    if (next > end) return null;
    const extra = buf.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);
    totalUncompressed += zip64Uncompressed(extra, u32(buf, pos + 24));
    seen++;
    pos = next;
  }
  if (seen !== entries) return null;
  return { entries: seen, uncompressed: totalUncompressed };
}

function overLimit(input, env = process.env) {
  const declared = readCentralDirectory(input);
  if (!declared) return null;
  const cap = limits(env);
  if (declared.entries > cap.entries)
    return {
      reason: 'docx_over_limit',
      detail: `${declared.entries} ZIP entries > RAG_DOCX_MAX_ENTRIES ${cap.entries}`,
    };
  if (declared.uncompressed > cap.uncompressed)
    return {
      reason: 'docx_over_limit',
      detail: `${declared.uncompressed} declared uncompressed bytes > RAG_DOCX_MAX_UNCOMPRESSED_BYTES ${cap.uncompressed}`,
    };
  return null;
}

module.exports = { limits, readCentralDirectory, overLimit };
