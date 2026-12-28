import { type NextRequest, NextResponse } from 'next/server';
import { getConfig } from '@/lib/config';
import {
  auditPageforge,
  authorizePageforge,
  pageforgeErrorResponse,
  readJsonBounded,
} from '@/lib/pageforge/authz';
import { getPageforgeStore } from '@/lib/pageforge/store';

export const dynamic = 'force-dynamic';
const MAX_FOLDER_BODY = 16 * 1024;

export async function GET(req: NextRequest) {
  try {
    await authorizePageforge(req);
    const data = await getPageforgeStore().getFolders();
    return NextResponse.json({ folders: data.value.folders, version: data.version });
  } catch (err) {
    return pageforgeErrorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const cfg = getConfig();
    const actor = await authorizePageforge(req, {
      write: true,
      maxBytes: MAX_FOLDER_BODY,
      publicUrl: cfg.tenant.publicUrl,
    });
    const body = await readJsonBounded(req, MAX_FOLDER_BODY);
    const folder = await getPageforgeStore().createFolder(
      String(body.name ?? ''),
      body.parentId ? String(body.parentId) : 'root',
    );
    auditPageforge({
      action: 'folder.create',
      kind: 'folders',
      assetId: folder.id,
      actor: actor.label,
    });
    return NextResponse.json({ folder }, { status: 201 });
  } catch (err) {
    return pageforgeErrorResponse(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const cfg = getConfig();
    const actor = await authorizePageforge(req, {
      write: true,
      maxBytes: MAX_FOLDER_BODY,
      publicUrl: cfg.tenant.publicUrl,
    });
    const body = await readJsonBounded(req, MAX_FOLDER_BODY);
    const folder = await getPageforgeStore().renameFolder(
      String(body.id ?? ''),
      String(body.name ?? ''),
    );
    auditPageforge({
      action: 'folder.rename',
      kind: 'folders',
      assetId: folder.id,
      actor: actor.label,
    });
    return NextResponse.json({ folder });
  } catch (err) {
    return pageforgeErrorResponse(err);
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const cfg = getConfig();
    const actor = await authorizePageforge(req, {
      write: true,
      maxBytes: MAX_FOLDER_BODY,
      publicUrl: cfg.tenant.publicUrl,
    });
    const id = req.nextUrl.searchParams.get('id') ?? '';
    await getPageforgeStore().deleteEmptyFolder(id);
    auditPageforge({ action: 'folder.delete', kind: 'folders', assetId: id, actor: actor.label });
    return NextResponse.json({ ok: true });
  } catch (err) {
    return pageforgeErrorResponse(err);
  }
}
