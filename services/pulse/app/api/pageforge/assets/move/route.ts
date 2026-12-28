import { type NextRequest, NextResponse } from 'next/server';
import { getConfig } from '@/lib/config';
import {
  auditPageforge,
  authorizePageforge,
  pageforgeErrorResponse,
  readJsonBounded,
} from '@/lib/pageforge/authz';
import {
  type AssetKind,
  assetPath,
  getPageforgeStore,
  PageforgeError,
} from '@/lib/pageforge/store';

export const dynamic = 'force-dynamic';
const MAX_MOVE_BODY = 16 * 1024;

export async function POST(req: NextRequest) {
  try {
    const cfg = getConfig();
    const actor = await authorizePageforge(req, {
      write: true,
      maxBytes: MAX_MOVE_BODY,
      publicUrl: cfg.tenant.publicUrl,
    });
    const body = await readJsonBounded(req, MAX_MOVE_BODY);
    const kind = String(body.kind ?? '');
    if (kind !== 'diagrams' && kind !== 'mermaid') {
      throw new PageforgeError(400, 'invalid_kind', 'kind must be diagrams or mermaid');
    }
    const id = String(body.id ?? '');
    const folderId = String(body.folderId ?? 'root');
    const updated = await getPageforgeStore().moveAsset(
      kind as AssetKind,
      id,
      folderId,
      typeof body.expectedVersion === 'string' ? body.expectedVersion : undefined,
    );
    auditPageforge({
      action: 'asset.move',
      kind: kind as AssetKind,
      assetId: updated.id,
      revId: updated.currentRevId,
      actor: actor.label,
    });
    return NextResponse.json({
      asset: { ...updated, url: assetPath(updated.kind, updated.id) },
    });
  } catch (err) {
    return pageforgeErrorResponse(err);
  }
}
