import { PageForgeFolderBrowser } from '@/components/pageforge/folder-browser';
import { auth } from '@/lib/auth';
import type { PulseUser } from '@/lib/auth-types';

export const dynamic = 'force-dynamic';

export default async function PageForgePage() {
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  const canWrite = Boolean(user?.id && user.operator !== true && user.viewerOnly !== true);
  return <PageForgeFolderBrowser canWrite={canWrite} />;
}
