import { type NextRequest, NextResponse } from 'next/server';
import { authorizePageforge, pageforgeErrorResponse } from '@/lib/pageforge/authz';
import {
  type AssetKind,
  assetPath,
  getPageforgeStore,
  PageforgeError,
} from '@/lib/pageforge/store';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    await authorizePageforge(req);
    const sp = req.nextUrl.searchParams;
    const folderId = sp.get('folderId') || undefined;
    const rawKind = sp.get('kind');
    if (rawKind && rawKind !== 'diagrams' && rawKind !== 'mermaid') {
      throw new PageforgeError(400, 'invalid_kind', 'kind must be diagrams or mermaid');
    }
    const q = sp.get('q') || undefined;
    const assets = await getPageforgeStore().listAssetsWithVersions({
      folderId,
      kind: (rawKind as AssetKind | null) ?? undefined,
      q,
    });
    return NextResponse.json({
      assets: assets.map(({ value: a, version }) => ({
        ...a,
        version,
        url: assetPath(a.kind, a.id),
      })),
    });
  } catch (err) {
    return pageforgeErrorResponse(err);
  }
}
