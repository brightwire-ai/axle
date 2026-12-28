import { type NextRequest, NextResponse } from 'next/server';
import { getConfig } from '@/lib/config';
import {
  auditPageforge,
  authorizePageforge,
  pageforgeErrorResponse,
  readJsonBounded,
} from '@/lib/pageforge/authz';
import { assetPath, getPageforgeStore } from '@/lib/pageforge/store';

export const dynamic = 'force-dynamic';
const MAX_BODY = 16 * 1024;

export async function POST(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const cfg = getConfig();
    const actor = await authorizePageforge(req, {
      write: true,
      maxBytes: MAX_BODY,
      publicUrl: cfg.tenant.publicUrl,
    });
    const { id } = await context.params;
    const body = await readJsonBounded(req, MAX_BODY);
    const result = await getPageforgeStore().restoreDiagramRevision({
      id,
      revId: typeof body.revId === 'string' ? body.revId : '',
      expectedVersion: typeof body.expectedVersion === 'string' ? body.expectedVersion : '',
      actor: actor.label,
    });
    auditPageforge({
      action: 'diagram.restore',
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
