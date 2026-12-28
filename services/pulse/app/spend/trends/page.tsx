import { redirect } from 'next/navigation';
import { hubViewer, VIEWER_REQUIRED } from '@/lib/hub/gate';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Model usage · Trends · Pulse' };

/** Legacy /spend/trends route: redirects hub viewers to /model-usage/trends (cloud spend lives on /spend). */
export default async function SpendTrendsRedirectPage() {
  if (!(await hubViewer('/spend/trends'))) return <p role="alert">{VIEWER_REQUIRED}</p>;
  redirect('/model-usage/trends');
}
