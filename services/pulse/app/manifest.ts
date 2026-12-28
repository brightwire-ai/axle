import type { MetadataRoute } from 'next';
import { buildPwaManifest } from '@/lib/pwa-manifest';

// Runtime brand / PULSE_CLIENT_NAME — never bake spoke names into the image.
export const dynamic = 'force-dynamic';

export default function manifest(): MetadataRoute.Manifest {
  return buildPwaManifest();
}
