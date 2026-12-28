/**
 * Read-only ZIP archive browsing for SharePoint files (hub ticket ddb46448: brand kits arrive as .zip).
 *
 * The archive is never downloaded whole: the reader fetches the End Of Central Directory from the file's
 * tail, the central directory, and then only the byte range of the one member it reads. No dependency:
 * stored (0) and deflate (8) members, ZIP64 sizes and offsets, CRC-32 checked.
 *
 * Safety: member names are untrusted user data. Encrypted members are refused. A member's declared size
 * is checked against the cap before inflating, and inflate is bounded by maxOutputLength (zip bombs).
 * safeMemberPath() refuses absolute paths, drive letters, backslashes and . / .. segments, so an
 * extracted member can never land outside the destination folder.
 */
import * as zlib from 'node:zlib';
import { inflateRawSync } from 'node:zlib';
import { SafetyError } from './policy.js';

/** Fetches bytes [start, end) of the archive. */
export type RangeReader = (start: number, end: number) => Promise<Buffer>;

export type ZipEntry = {
  name: string;
  isDirectory: boolean;
  method: number;
  encrypted: boolean;
  crc32: number;
  compressedSize: number;
  size: number;
  localHeaderOffset: number;
  modified: string | null;
};

export const MAX_ARCHIVE_ENTRIES = 10_000;
const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;
const EOCD_MIN = 22;
const EOCD_MAX_SCAN = EOCD_MIN + 0xffff;

// zlib.crc32 exists from Node 22.2; the table fallback keeps older 22.x runtimes working.
let CRC_TABLE: Uint32Array | null = null;
export function crc32(buf: Buffer): number {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const native = (zlib as any).crc32 as ((b: Buffer) => number) | undefined;
  if (typeof native === 'function') return native(buf) >>> 0;
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function notZip(detail: string): SafetyError {
  return new SafetyError(`not a readable ZIP archive: ${detail}`);
}

/** MS-DOS date/time to ISO (UTC as written; ZIP stores local time without a zone). */
function dosDateTime(date: number, time: number): string | null {
  if (!date) return null;
  const y = ((date >> 9) & 0x7f) + 1980;
  const mo = (date >> 5) & 0x0f;
  const d = date & 0x1f;
  const h = (time >> 11) & 0x1f;
  const mi = (time >> 5) & 0x3f;
  const s = (time & 0x1f) * 2;
  if (mo < 1 || mo > 12 || d < 1) return null;
  return new Date(Date.UTC(y, mo - 1, d, h, mi, s)).toISOString().replace('.000Z', 'Z');
}

function readU64(buf: Buffer, off: number): number {
  const v = buf.readBigUInt64LE(off);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw notZip('ZIP64 value too large');
  return Number(v);
}

/** Lists the archive's entries from its central directory. `totalSize` is the archive's byte size. */
export async function listZipEntries(read: RangeReader, totalSize: number): Promise<ZipEntry[]> {
  if (totalSize < EOCD_MIN) throw notZip('file too small');
  const tailStart = Math.max(0, totalSize - EOCD_MAX_SCAN);
  const tail = await read(tailStart, totalSize);
  let eocd = -1;
  for (let i = tail.length - EOCD_MIN; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw notZip('no end of central directory record');

  let count = tail.readUInt16LE(eocd + 10);
  let cdSize = tail.readUInt32LE(eocd + 12);
  let cdOffset = tail.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const loc = eocd - 20;
    if (loc < 0 || tail.readUInt32LE(loc) !== ZIP64_LOCATOR_SIG)
      throw notZip('ZIP64 locator missing');
    const z64Offset = readU64(tail, loc + 8);
    const z64 = await read(z64Offset, Math.min(totalSize, z64Offset + 56));
    if (z64.length < 56 || z64.readUInt32LE(0) !== ZIP64_EOCD_SIG)
      throw notZip('ZIP64 end record missing');
    count = readU64(z64, 32);
    cdSize = readU64(z64, 40);
    cdOffset = readU64(z64, 48);
  }
  if (count > MAX_ARCHIVE_ENTRIES) {
    throw new SafetyError(
      `archive has ${count} entries; more than the ${MAX_ARCHIVE_ENTRIES} this tool reads`,
    );
  }
  if (cdOffset + cdSize > totalSize) throw notZip('central directory outside the file');

  const cd = await read(cdOffset, cdOffset + cdSize);
  const entries: ZipEntry[] = [];
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > cd.length || cd.readUInt32LE(p) !== CEN_SIG)
      throw notZip('corrupt central directory');
    const flags = cd.readUInt16LE(p + 8);
    const method = cd.readUInt16LE(p + 10);
    const time = cd.readUInt16LE(p + 12);
    const date = cd.readUInt16LE(p + 14);
    const crc = cd.readUInt32LE(p + 16);
    let compressedSize = cd.readUInt32LE(p + 20);
    let size = cd.readUInt32LE(p + 24);
    const nameLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    let localHeaderOffset = cd.readUInt32LE(p + 42);
    const nameStart = p + 46;
    if (nameStart + nameLen + extraLen + commentLen > cd.length)
      throw notZip('corrupt central directory');
    // Bit 11 = UTF-8 names; otherwise CP437, which only differs from latin1 above 0x7f.
    const name = cd.toString(flags & 0x800 ? 'utf8' : 'latin1', nameStart, nameStart + nameLen);

    // ZIP64 extended information: only the fields whose 32-bit value is saturated, in this order.
    let e = nameStart + nameLen;
    const extraEnd = e + extraLen;
    while (e + 4 <= extraEnd) {
      const id = cd.readUInt16LE(e);
      const len = cd.readUInt16LE(e + 2);
      if (id === 0x0001) {
        let q = e + 4;
        if (size === 0xffffffff && q + 8 <= e + 4 + len) {
          size = readU64(cd, q);
          q += 8;
        }
        if (compressedSize === 0xffffffff && q + 8 <= e + 4 + len) {
          compressedSize = readU64(cd, q);
          q += 8;
        }
        if (localHeaderOffset === 0xffffffff && q + 8 <= e + 4 + len) {
          localHeaderOffset = readU64(cd, q);
        }
      }
      e += 4 + len;
    }

    entries.push({
      name,
      isDirectory: name.endsWith('/'),
      method,
      encrypted: (flags & 0x1) !== 0,
      crc32: crc >>> 0,
      compressedSize,
      size,
      localHeaderOffset,
      modified: dosDateTime(date, time),
    });
    p = extraEnd + commentLen;
  }
  return entries;
}

/** Reads and decompresses one member, refusing anything over maxBytes uncompressed. */
export async function readZipMember(
  read: RangeReader,
  totalSize: number,
  entry: ZipEntry,
  maxBytes: number,
): Promise<Buffer> {
  if (entry.isDirectory)
    throw new SafetyError(`'${entry.name}' is a folder inside the archive, not a file`);
  if (entry.encrypted)
    throw new SafetyError(
      `'${entry.name}' is encrypted; password-protected archives are not supported`,
    );
  if (entry.method !== 0 && entry.method !== 8) {
    throw new SafetyError(
      `'${entry.name}' uses compression method ${entry.method}; only stored and deflate are supported`,
    );
  }
  if (entry.size > maxBytes) {
    throw new SafetyError(
      `'${entry.name}' is ${entry.size} bytes uncompressed; over the ${maxBytes}-byte cap`,
    );
  }
  const lo = entry.localHeaderOffset;
  if (lo + 30 > totalSize) throw notZip(`'${entry.name}' local header outside the file`);
  const local = await read(lo, lo + 30);
  if (local.length < 30 || local.readUInt32LE(0) !== LOC_SIG)
    throw notZip(`'${entry.name}' local header missing`);
  const dataStart = lo + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > totalSize) throw notZip(`'${entry.name}' data outside the file`);
  const raw = entry.compressedSize ? await read(dataStart, dataEnd) : Buffer.alloc(0);

  let out: Buffer;
  if (entry.method === 0) {
    out = raw;
  } else {
    try {
      out = inflateRawSync(raw, { maxOutputLength: Math.max(1, maxBytes) });
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    } catch (e: any) {
      if (
        e?.code === 'ERR_BUFFER_TOO_LARGE' ||
        /maxOutputLength|buffer/i.test(String(e?.message))
      ) {
        throw new SafetyError(`'${entry.name}' inflates past the ${maxBytes}-byte cap`);
      }
      throw notZip(`'${entry.name}' does not inflate (${e?.message ?? e})`);
    }
  }
  if (out.length !== entry.size)
    throw notZip(`'${entry.name}' size mismatch (${out.length} != ${entry.size})`);
  if (crc32(out) >>> 0 !== entry.crc32) throw notZip(`'${entry.name}' CRC mismatch`);
  return out;
}

/**
 * Splits a member name into safe path segments, or returns null when it must not be written anywhere
 * (absolute, drive letter, backslash, . or .. segment, control characters).
 */
export function safeMemberPath(name: string): string[] | null {
  if (!name || name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) return null;
  // eslint-disable-next-line no-control-regex
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
  if (/[\x00-\x1f]/.test(name)) return null;
  const segs = name.split('/').filter((s, i, all) => !(s === '' && i === all.length - 1));
  if (segs.length === 0 || segs.some((s) => s === '' || s === '.' || s === '..' || s.trim() !== s))
    return null;
  return segs;
}

/** macOS resource forks and Finder metadata: never useful to an agent, skipped on extract. */
export function isArchiveJunk(name: string): boolean {
  return name.startsWith('__MACOSX/') || /(^|\/)\._/.test(name) || /(^|\/)\.DS_Store$/.test(name);
}
