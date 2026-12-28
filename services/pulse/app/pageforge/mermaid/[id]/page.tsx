import { notFound } from 'next/navigation';
import { MermaidViewerClient } from '@/components/pageforge/mermaid-viewer-client';
import { auth } from '@/lib/auth';
import type { PulseUser } from '@/lib/auth-types';
import {
  type AssetPointer,
  assetPath,
  getPageforgeStore,
  PageforgeError,
} from '@/lib/pageforge/store';

export const dynamic = 'force-dynamic';

export default async function MermaidViewerPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  const canWrite = Boolean(user?.id && user.operator !== true && user.viewerOnly !== true);
  let pointer: AssetPointer;
  let version = '';
  let source = '';
  try {
    const store = getPageforgeStore();
    const res = await store.getPointer('mermaid', id);
    pointer = res.value;
    version = res.version;
    source = (
      await store.readRevisionBlob('mermaid', pointer.id, pointer.currentRevId, 'mmd')
    ).toString('utf8');
  } catch (err) {
    if (err instanceof PageforgeError && (err.status === 404 || err.status === 400)) notFound();
    throw err;
  }

  return (
    <MermaidViewerClient
      asset={{ ...pointer, url: assetPath('mermaid', pointer.id) }}
      initialVersion={version}
      source={source}
      canWrite={canWrite}
    />
  );
}
