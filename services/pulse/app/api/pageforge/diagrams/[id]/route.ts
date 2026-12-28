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

export async function GET(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    await authorizePageforge(req);
    const { id } = await context.params;
    const store = getPageforgeStore();
    const { value: pointer, version } = await store.getPointer('diagrams', id);
    const xmlBuf = await store.readRevisionBlob(
      'diagrams',
      pointer.id,
      pointer.currentRevId,
      'drawio',
    );
    return NextResponse.json({
      diagram: { ...pointer, url: assetPath('diagrams', pointer.id) },
      version,
      xml: xmlBuf.toString('utf8'),
    });
  } catch (err) {
    return pageforgeErrorResponse(err);
  }
}

export async function PUT(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const cfg = getConfig();
    const actor = await authorizePageforge(req, {
      write: true,
      maxBytes: MAX_BODY,
      publicUrl: cfg.tenant.publicUrl,
    });
    const { id } = await context.params;
    const body = await readJsonBounded(req, MAX_BODY);
    const pngBase64 = typeof body.pngBase64 === 'string' ? body.pngBase64 : '';
    const png = pngBase64 ? Buffer.from(pngBase64, 'base64') : undefined;
    const result = await getPageforgeStore().saveDiagramRevision({
      id,
      xml: typeof body.xml === 'string' ? body.xml : '',
      expectedVersion: typeof body.expectedVersion === 'string' ? body.expectedVersion : '',
      actor: actor.label,
      title: typeof body.title === 'string' ? body.title : undefined,
      png,
      note: typeof body.note === 'string' ? body.note : undefined,
    });
    auditPageforge({
      action: 'diagram.save',
      kind: 'diagrams',
      assetId: result.pointer.id,
      revId: result.revId,
      actor: actor.label,
    });
    return NextResponse.json({
      diagram: { ...result.pointer, url: assetPath('diagrams', result.pointer.id) },
      version: result.version,
      revId: result.revId,
    });
  } catch (err) {
    return pageforgeErrorResponse(err);
  }
}

export async function PATCH(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const cfg = getConfig();
    const maxBytes = 16 * 1024;
    const actor = await authorizePageforge(req, {
      write: true,
      maxBytes,
      publicUrl: cfg.tenant.publicUrl,
    });
    const { id } = await context.params;
    const body = await readJsonBounded(req, maxBytes);
    const { value, version } = await getPageforgeStore().renameAsset(
      'diagrams',
      id,
      typeof body.title === 'string' ? body.title : '',
      actor.label,
      typeof body.expectedVersion === 'string' ? body.expectedVersion : undefined,
    );
    auditPageforge({
      action: 'diagram.rename',
      kind: 'diagrams',
      assetId: value.id,
      revId: value.currentRevId,
      actor: actor.label,
    });
    return NextResponse.json({
      diagram: { ...value, url: assetPath('diagrams', value.id) },
      version,
    });
  } catch (err) {
    return pageforgeErrorResponse(err);
  }
}
