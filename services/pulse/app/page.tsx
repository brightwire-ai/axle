import { getConfig } from '@/lib/config';
import { HubToday } from './hub-today';
import { SpokeToday } from './spoke-today';

export const dynamic = 'force-dynamic';

/**
 * Landing page. Hub mode renders the hub Today view (app/hub-today.tsx);
 * spoke mode renders the spoke Today view (app/spoke-today.tsx).
 */
export default function Home() {
  const cfg = getConfig();
  if (cfg.mode === 'hub') return <HubToday />;
  return <SpokeToday />;
}
