import { notFound } from 'next/navigation';
import { DrawioEditorClient } from '@/components/pageforge/drawio-editor-client';
import { auth } from '@/lib/auth';
import type { PulseUser } from '@/lib/auth-types';
import { getConfig } from '@/lib/config';
import { resolveEditorConfig } from '@/lib/pageforge/editor';
import {
  type AssetPointer,
  assetPath,
  getPageforgeStore,
  PageforgeError,
} from '@/lib/pageforge/store';

export const dynamic = 'force-dynamic';

export default async function DiagramEditorPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ fullscreen?: string }>;
}) {
  const { id } = await params;
  const { fullscreen } = await searchParams;
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  const canWrite = Boolean(user?.id && user.operator !== true && user.viewerOnly !== true);
  const cfg = getConfig();
  const editor = resolveEditorConfig(cfg.pageforge?.drawioEditorUrl, cfg.tenant.publicUrl);

  let pointer: AssetPointer;
  let version = '';
  let xml = '';
  try {
    const store = getPageforgeStore();
    const res = await store.getPointer('diagrams', id);
    pointer = res.value;
    version = res.version;
    xml = (
      await store.readRevisionBlob('diagrams', pointer.id, pointer.currentRevId, 'drawio')
    ).toString('utf8');
  } catch (err) {
    if (err instanceof PageforgeError && (err.status === 404 || err.status === 400)) notFound();
    throw err;
  }

  return (
    <DrawioEditorClient
      diagramId={pointer.id}
      initialDiagram={{ ...pointer, url: assetPath('diagrams', pointer.id) }}
      initialVersion={version}
      initialXml={xml}
      editor={editor}
      canWrite={canWrite}
      fullscreen={fullscreen === '1'}
    />
  );
}
