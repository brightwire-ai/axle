/**
 * Create a new .xlsx and limit later row edits to workbooks this server created.
 *
 * Saving uses uploadSmallFile (the same Graph PUT as sharepoint_upload_file, which is how
 * Word and PowerPoint saves land): site allowlist, drive-to-site binding, conflict fail,
 * and MAX_UPLOAD_BYTES. There is no overwrite and no delete.
 *
 * The tools stay off until the tenant policy sets excelCreate true and lists libraries.
 * An allowlisted library does not widen the site allowlist.
 */

import { ACL_OFF, type ActorAcl, excelCreateGateMessage, libraryMatches } from './actor-acl.js';
import { type GraphDriveItem, loadDrive, uploadSmallFile } from './graph.js';
import { SafetyError } from './policy.js';
import type { TenantCreds } from './tenants.js';
import { defaultContentTypeForName } from './upload.js';
import { buildXlsx, type WorkbookSheetSpec } from './xlsx-build.js';

/** A single .xlsx file name. No path, no other extension, no overwrite choice. */
export function assertWorkbookFileName(name: string): string {
  const n = (name ?? '').trim();
  if (
    !n ||
    n.length > 160 ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
    /[\u0000-\u001f]/.test(n) ||
    n.includes('/') ||
    n.includes('\\') ||
    n.includes('..')
  ) {
    throw new SafetyError('name must be a single file name ending in .xlsx');
  }
  if (!/\.xlsx$/i.test(n)) throw new SafetyError('name must be a single file name ending in .xlsx');
  return n;
}

/**
 * Refuse unless this tenant opted in and the drive is one of its libraries.
 * Reads the drive (so the library URL can be checked) and does not write.
 */
export async function assertExcelLibrary(creds: TenantCreds, driveId: string): Promise<void> {
  const acl: ActorAcl = creds.actorAcl ?? ACL_OFF;
  const gate = excelCreateGateMessage(acl, creds.slug);
  if (gate) throw new SafetyError(gate);
  const drive = await loadDrive(creds, driveId);
  if (!libraryMatches(acl.excelLibraries, drive)) {
    const where = drive.webUrl ? ` (${drive.webUrl})` : '';
    throw new SafetyError(
      `Drive ${driveId}${where} is not on mcp.servers.sharepoint.tenantPolicy.${creds.slug}.excelLibraries; refusing without writing.`,
    );
  }
}

/**
 * Build the package and upload it with conflict fail. Caller has already passed writeGate.
 * Returns the drive item Graph stored (id, name, webUrl).
 */
export async function createWorkbook(
  creds: TenantCreds,
  opts: {
    siteId: string;
    driveId: string;
    parentItemId?: string | null;
    name: string;
    sheets: WorkbookSheetSpec[];
    maxCells: number;
    maxBytes: number;
  },
): Promise<GraphDriveItem> {
  const name = assertWorkbookFileName(opts.name);
  const gate = excelCreateGateMessage(creds.actorAcl ?? ACL_OFF, creds.slug);
  if (gate) throw new SafetyError(gate);
  const bytes = buildXlsx(opts.sheets, opts.maxCells);
  if (bytes.length > opts.maxBytes) {
    throw new SafetyError(
      `Workbook is ${bytes.length} bytes, over MAX_UPLOAD_BYTES (${opts.maxBytes}); use fewer cells`,
    );
  }
  if (bytes.subarray(0, 4).toString('hex') !== '504b0304') {
    throw new SafetyError('workbook writer did not produce an Office package');
  }
  await assertExcelLibrary(creds, opts.driveId);
  return uploadSmallFile(creds, {
    siteId: opts.siteId,
    driveId: opts.driveId,
    parentItemId: opts.parentItemId,
    name,
    content: bytes,
    conflict: 'fail',
    maxBytes: opts.maxBytes,
    contentType: defaultContentTypeForName(name),
  });
}
