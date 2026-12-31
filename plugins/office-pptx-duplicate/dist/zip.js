'use strict';

const zlib = require('node:zlib');

const MAX_ENTRIES = 2000;
const MAX_UNCOMPRESSED = 32 * 1024 * 1024;
const MAX_NAME = 512;

function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function fail(message) {
  const err = new Error(message);
  err.name = 'PptxError';
  throw err;
}

function safeName(name) {
  if (!name || name.length > MAX_NAME) fail('malformed package: member name is invalid');
  if (name.includes('\\') || name.startsWith('/') || name.includes('\0')) {
    fail('malformed package: member name is invalid');
  }
  const parts = name.split('/');
  if (parts.some((p) => p === '..' || p === '.')) fail('malformed package: member name is invalid');
  return name;
}

function readZip(buf, opts = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) fail('malformed package: not a ZIP archive');
  const maxEntries = opts.maxEntries ?? MAX_ENTRIES;
  const maxUncompressed = opts.maxUncompressed ?? MAX_UNCOMPRESSED;
  let eocd = -1;
  const scanFrom = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= scanFrom; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) fail('malformed package: not a ZIP archive');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    fail('malformed package: ZIP64 is not supported');
  }
  if (count > maxEntries) fail('malformed package: too many members');
  if (cdOffset + cdSize > buf.length) fail('malformed package: central directory is truncated');

  const members = [];
  let p = cdOffset;
  let total = 0;
  for (let n = 0; n < count; n += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) {
      fail('malformed package: central directory is truncated');
    }
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compressedSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const nameStart = p + 46;
    if (nameStart + nameLen + extraLen + commentLen > buf.length) {
      fail('malformed package: central directory is truncated');
    }
    const name = safeName(buf.toString(flags & 0x800 ? 'utf8' : 'utf8', nameStart, nameStart + nameLen));
    p = nameStart + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    if (flags & 0x1) fail('malformed package: encrypted members are refused');
    if (method !== 0 && method !== 8) fail('malformed package: unsupported compression');
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) {
      fail('malformed package: local header is truncated');
    }
    const localNameLen = buf.readUInt16LE(localOff + 26);
    const localExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) fail('malformed package: member data is truncated');
    const compressed = buf.subarray(dataStart, dataEnd);
    let data;
    try {
      data = method === 0 ? Buffer.from(compressed) : zlib.inflateRawSync(compressed, { maxOutputLength: size || maxUncompressed });
    } catch {
      fail('malformed package: member could not be inflated');
    }
    if (data.length !== size) fail('malformed package: member size mismatch');
    if (crc32(data) !== crc) fail('malformed package: member checksum mismatch');
    total += data.length;
    if (total > maxUncompressed) fail('malformed package: uncompressed size exceeds limit');
    members.push({ name, data });
  }
  return members;
}

function writeZip(members) {
  if (members.length > MAX_ENTRIES) fail('package has too many members');
  const locals = [];
  const cens = [];
  let offset = 0;
  for (const m of members) {
    const name = Buffer.from(safeName(m.name), 'utf8');
    const raw = Buffer.isBuffer(m.data) ? m.data : Buffer.from(String(m.data), 'utf8');
    const method = raw.length === 0 ? 0 : 8;
    const body = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x800, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(raw.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    cens.push(cen, name);
    offset += local.length + name.length + body.length;
  }
  const cd = Buffer.concat(cens);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(members.length, 8);
  eocd.writeUInt16LE(members.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

module.exports = { readZip, writeZip, crc32, MAX_ENTRIES, MAX_UNCOMPRESSED };
