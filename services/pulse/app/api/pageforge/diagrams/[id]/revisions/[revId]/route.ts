import { type NextRequest, NextResponse } from 'next/server';
import { authorizePageforge, pageforgeErrorResponse } from '@/lib/pageforge/authz';
import { getPageforgeStore, PageforgeError } from '@/lib/pageforge/store';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string; revId: string }> },
) {
  try {
    await authorizePageforge(req);
    const { id, revId } = await context.params;
    const format = (req.nextUrl.searchParams.get('format') || 'drawio').toLowerCase();
    if (format !== 'drawio' && format !== 'png') {
      throw new PageforgeError(400, 'invalid_format', 'format must be drawio or png');
    }
    const data = await getPageforgeStore().readRevisionBlob('diagrams', id, revId, format);
    const download = req.nextUrl.searchParams.get('download') !== '0';
    const contentType = format === 'png' ? 'image/png' : 'application/xml; charset=utf-8';
    const filename = `${id}-${revId}.${format}`.replace(/[^A-Za-z0-9._-]/g, '_');
    return new NextResponse(new Uint8Array(data), {
      status: 200,
      headers: {
        'content-type': contentType,
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, max-age=31536000, immutable',
        'content-disposition': `${download ? 'attachment' : 'inline'}; filename="${filename}"`,
      },
    });
  } catch (err) {
    return pageforgeErrorResponse(err);
  }
}
