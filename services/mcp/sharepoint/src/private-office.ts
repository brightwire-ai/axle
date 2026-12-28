import { createHash } from 'node:crypto';
import { listZipEntries, readZipMember } from './archive.js';
import { SafetyError } from './policy.js';
/** Private hub run-turn capability. No caller arguments can mint it. */
export type PrivateOffice = { tenant: string; turn: string; expires: number };
export function parsePrivateOffice(
  raw: unknown,
  tenant?: string,
  now = Date.now(),
): PrivateOffice | null {
  if (typeof raw !== 'string' || raw.length > 400) return null;
  try {
    const v = JSON.parse(raw);
    if (!v || Array.isArray(v) || Object.keys(v).sort().join(',') !== 'expires,tenant,turn')
      return null;
    if (
      typeof v.tenant !== 'string' ||
      !/^[a-z][a-z0-9-]{0,62}$/.test(v.tenant) ||
      (tenant && v.tenant !== tenant)
    )
      return null;
    if (
      typeof v.turn !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v.turn)
    )
      return null;
    if (
      !Number.isSafeInteger(v.expires) ||
      v.expires <= now ||
      v.expires > now + 2 * 60 * 60 * 1000
    )
      return null;
    return v;
  } catch {
    return null;
  }
}

export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
type Receipt = { expires: number; sha: string };
const saved = new Map<string, Receipt>();
function key(scope: PrivateOffice, site: string, drive: string, item: string): string {
  return JSON.stringify([scope.tenant, scope.turn, site, drive, item]);
}
export function officeActive(
  scope: PrivateOffice | undefined,
  tenant: string,
): scope is PrivateOffice {
  return !!scope && !!parsePrivateOffice(JSON.stringify(scope), tenant);
}
export function rememberOfficeSave(
  scope: PrivateOffice,
  site: string,
  drive: string,
  item: string,
  bytes: Buffer,
): void {
  for (const [k, v] of saved) if (v.expires <= Date.now()) saved.delete(k);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  if (saved.size >= 1024) saved.delete(saved.keys().next().value!);
  saved.set(key(scope, site, drive, item), {
    expires: scope.expires,
    sha: createHash('sha256').update(bytes).digest('hex'),
  });
}
export function officeReceipt(
  scope: PrivateOffice,
  site: string,
  drive: string,
  item: string,
  bytes?: Buffer,
): boolean {
  const receipt = saved.get(key(scope, site, drive, item));
  return (
    !!receipt &&
    receipt.expires > Date.now() &&
    (!bytes || receipt.sha === createHash('sha256').update(bytes).digest('hex'))
  );
}
/** Check the OOXML package, not just its extension or a PK prefix. Bounded inflation. */
export async function assertOfficeDocx(name: string, mime: string, bytes: Buffer): Promise<void> {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
  if (!/^[^/\\\x00-\x1f]+\.docx$/i.test(name) || mime !== DOCX_MIME)
    throw new SafetyError('private hub Office requires a DOCX name and MIME type');
  const read = async (start: number, end: number) => bytes.subarray(start, end);
  const entries = await listZipEntries(read, bytes.length);
  if (entries.some((e) => /vbaProject|\.bin$/i.test(e.name)))
    throw new SafetyError('private hub Office refuses macro or embedded binary packages');
  for (const name of ['[Content_Types].xml', 'word/document.xml']) {
    const matches = entries.filter((e) => e.name === name);
    if (matches.length !== 1)
      throw new SafetyError('private hub Office requires an OOXML Word package');
    const content =
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      (await readZipMember(read, bytes.length, matches[0]!, 4 * 1024 * 1024)).toString('utf8');
    if (
      name === '[Content_Types].xml' &&
      (!content.includes(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
      ) ||
        /macroEnabled/i.test(content))
    )
      throw new SafetyError('private hub Office requires a non-macro Word document');
    if (name === 'word/document.xml' && !/<w:document[\s>]/.test(content))
      throw new SafetyError('private hub Office requires Word document XML');
  }
}
