import { HubHeader } from '@/components/hub/hub-ui';
import { ProjectsView } from '@/components/hub/projects-view';
import { getTenantLinks } from '@/lib/config';
import { hubViewer, VIEWER_REQUIRED } from '@/lib/hub/gate';
import { hubReadOptions } from '@/lib/hub/human-token';
import { loadProjects } from '@/lib/hub/projects';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Projects · Pulse' };

export default async function FleetProjectsPage() {
  if (!(await hubViewer('/projects/fleet'))) return <p role="alert">{VIEWER_REQUIRED}</p>;
  const model = await loadProjects(await hubReadOptions());
  return (
    <div className="space-y-6 py-6">
      <HubHeader
        title="Projects"
        subtitle="Project and process health across the fleet: counts and states only, no card content."
      />
      <ProjectsView model={model} tenantLinks={getTenantLinks()} />
    </div>
  );
}
