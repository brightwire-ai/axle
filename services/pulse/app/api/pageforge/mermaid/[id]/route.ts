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

export async function GET(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    await authorizePageforge(req);
    const { id } = await context.params;
    const store = getPageforgeStore();
    const { value: pointer, version } = await store.getPointer('mermaid', id);
    const srcBuf = await store.readRevisionBlob('mermaid', pointer.id, pointer.currentRevId, 'mmd');
    return NextResponse.json({
      mermaid: { ...pointer, url: assetPath('mermaid', pointer.id) },
      version,
      source: srcBuf.toString('utf8'),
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
    const svg =
      typeof body.svg === 'string' && body.svg ? Buffer.from(body.svg, 'utf8') : undefined;
    const pngBase64 = typeof body.pngBase64 === 'string' ? body.pngBase64 : '';
    const png = pngBase64 ? Buffer.from(pngBase64, 'base64') : undefined;
    const result = await getPageforgeStore().saveMermaidRevision({
      id,
      source: typeof body.source === 'string' ? body.source : '',
      expectedVersion: typeof body.expectedVersion === 'string' ? body.expectedVersion : '',
      actor: actor.label,
      title: typeof body.title === 'string' ? body.title : undefined,
      svg,
      png,
      note: typeof body.note === 'string' ? body.note : undefined,
    });
    auditPageforge({
      action: 'mermaid.save',
      kind: 'mermaid',
      assetId: result.pointer.id,
      revId: result.revId,
      actor: actor.label,
    });
    return NextResponse.json({
      mermaid: { ...result.pointer, url: assetPath('mermaid', result.pointer.id) },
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
      'mermaid',
      id,
      typeof body.title === 'string' ? body.title : '',
      actor.label,
      typeof body.expectedVersion === 'string' ? body.expectedVersion : undefined,
    );
    auditPageforge({
      action: 'mermaid.rename',
      kind: 'mermaid',
      assetId: value.id,
      revId: value.currentRevId,
      actor: actor.label,
    });
    return NextResponse.json({
      mermaid: { ...value, url: assetPath('mermaid', value.id) },
      version,
    });
  } catch (err) {
    return pageforgeErrorResponse(err);
  }
}
