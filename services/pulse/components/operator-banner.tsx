import { OPERATOR_BANNER, VIEWER_ONLY_BANNER } from '@/lib/operator';

/** Shown on every signed-in page of a hub-admin operator or scoped viewer-only render session (MS11): read-only. */
export function OperatorBanner({
  show,
  viewerOnly = false,
}: {
  show: boolean;
  viewerOnly?: boolean;
}) {
  if (!show) return null;
  return (
    <div
      role="status"
      data-testid="operator-banner"
      className="w-full bg-amber-100 px-4 py-1.5 text-center text-xs font-semibold text-amber-900"
    >
      {viewerOnly ? VIEWER_ONLY_BANNER : OPERATOR_BANNER}
    </div>
  );
}
