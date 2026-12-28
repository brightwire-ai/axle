import { type NextRequest, NextResponse } from 'next/server';
import { getConfig } from '@/lib/config';
import {
  auditPageforge,
  authorizePageforge,
  pageforgeErrorResponse,
  readJsonBounded,
} from '@/lib/pageforge/authz';
import { assetPath, getPageforgeStore, MAX_DRAWIO_BYTES } from '@/lib/pageforge/store';

export const dynamic = 'force-dynamic';
const MAX_BODY = MAX_DRAWIO_BYTES + 256 * 1024;

export async function GET(req: NextRequest) {
  try {
    await authorizePageforge(req);
    const folderId = req.nextUrl.searchParams.get('folderId') || undefined;
    const assets = await getPageforgeStore().listAssets({ kind: 'diagrams', folderId });
    return NextResponse.json({
      diagrams: assets.map((a) => ({ ...a, url: assetPath('diagrams', a.id) })),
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
    const pngBase64 = typeof body.pngBase64 === 'string' ? body.pngBase64 : '';
    const png = pngBase64 ? Buffer.from(pngBase64, 'base64') : undefined;
    const defaultXml =
      '<mxfile><diagram id="page-1" name="Page-1"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>';
    const result = await getPageforgeStore().createDiagram({
      title: typeof body.title === 'string' ? body.title : 'Untitled diagram',
      folderId: typeof body.folderId === 'string' ? body.folderId : 'root',
      xml: typeof body.xml === 'string' && body.xml.trim() ? body.xml : defaultXml,
      actor: actor.label,
      png,
      note: typeof body.note === 'string' ? body.note : undefined,
    });
    auditPageforge({
      action: 'diagram.create',
      kind: 'diagrams',
      assetId: result.pointer.id,
      revId: result.revId,
      actor: actor.label,
    });
    return NextResponse.json(
      {
        diagram: { ...result.pointer, url: assetPath('diagrams', result.pointer.id) },
        version: result.version,
        revId: result.revId,
      },
      { status: 201 },
    );
  } catch (err) {
    return pageforgeErrorResponse(err);
  }
}
