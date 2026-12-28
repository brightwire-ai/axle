import { getConfig } from '@/lib/config';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Boards · Pulse',
  description: 'Kanban boards for project and task management.',
};

/** Boards module embed; the URL comes from pulse.config.serviceUrls.boards (or .planka). */
export default function ProjectsPage() {
  const urls = getConfig().serviceUrls;
  const boardsUrl = urls.boards ?? urls.planka;

  if (!boardsUrl) {
    return (
      <div className="flex h-[calc(100vh-200px)] items-center justify-center">
        <div className="text-center space-y-4">
          <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-brand-purple/10 text-brand-purple mx-auto">
            <span className="material-symbol text-3xl">view_kanban</span>
          </div>
          <h2 className="text-xl font-bold text-brand-purple">Boards are not enabled</h2>
          <p className="text-sm text-brand-ink-soft max-w-md">
            Opt into the boards module in the fleet repo (modules.yaml) and set its service URL in
            pulse-values.yaml.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      className="-mx-5 -mt-8 -mb-8 lg:-mx-8 flex flex-col"
      style={{ height: 'calc(100dvh - 65px)' }}
    >
      <iframe
        src={boardsUrl}
        className="w-full flex-1 border-none"
        allow="clipboard-write; clipboard-read"
        title="Boards"
      />
    </div>
  );
}
