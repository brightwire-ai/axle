import { type NextRequest, NextResponse } from 'next/server';
import { getConfig } from '@/lib/config';
import {
  auditPageforge,
  authorizePageforge,
  pageforgeErrorResponse,
  readJsonBounded,
} from '@/lib/pageforge/authz';
import { assetPath, getPageforgeStore, MAX_MERMAID_BYTES } from '@/lib/pageforge/store';

export const dynamic = 'force-dynamic';
const MAX_BODY = MAX_MERMAID_BYTES + 1024 * 1024;

export async function GET(req: NextRequest) {
  try {
    await authorizePageforge(req);
    const folderId = req.nextUrl.searchParams.get('folderId') || undefined;
    const assets = await getPageforgeStore().listAssets({ kind: 'mermaid', folderId });
    return NextResponse.json({
      mermaid: assets.map((a) => ({ ...a, url: assetPath('mermaid', a.id) })),
    });
  } catch (err) {
    return pageforgeErrorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const cfg = getConfig();
    const actor = await authorizePageforge(req, {
      write: true,
      maxBytes: MAX_BODY,
      publicUrl: cfg.tenant.publicUrl,
    });
    const body = await readJsonBounded(req, MAX_BODY);
    const svg =
      typeof body.svg === 'string' && body.svg ? Buffer.from(body.svg, 'utf8') : undefined;
    const pngBase64 = typeof body.pngBase64 === 'string' ? body.pngBase64 : '';
    const png = pngBase64 ? Buffer.from(pngBase64, 'base64') : undefined;
    const result = await getPageforgeStore().createMermaid({
      title: typeof body.title === 'string' ? body.title : 'Untitled Mermaid diagram',
      folderId: typeof body.folderId === 'string' ? body.folderId : 'root',
      source: typeof body.source === 'string' ? body.source : '',
      svg,
      png,
      actor: actor.label,
      note: typeof body.note === 'string' ? body.note : undefined,
    });
    auditPageforge({
      action: 'mermaid.create',
      kind: 'mermaid',
      assetId: result.pointer.id,
      revId: result.revId,
      actor: actor.label,
    });
    return NextResponse.json(
      {
        mermaid: { ...result.pointer, url: assetPath('mermaid', result.pointer.id) },
        version: result.version,
        revId: result.revId,
      },
      { status: 201 },
    );
  } catch (err) {
    return pageforgeErrorResponse(err);
  }
}
