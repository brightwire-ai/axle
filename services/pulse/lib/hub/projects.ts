import { type HubClientOptions, type HubResult, hubClient } from './control-api';

/** One tenant x board, metrics only (openapi FleetProjectBoard): the API has no card title or comment field. */
export interface ProjectBoard {
  boardId: string;
  boardName?: string | null;
  phase?: string | null;
  status?: string | null;
  cards?: number;
  byList?: Record<string, number>;
  waitingOnHuman?: number;
  oldestWaitingHours?: number | null;
  stalled?: number;
  findings?: number;
  overEstimate?: boolean;
  overCap?: boolean;
  estimateUsd?: number | null;
  capUsd?: number | null;
  windowSpendUsd?: number | null;
  runnersInFlight?: number | null;
}

/** `GET /api/fleet/projects` (openapi FleetProjects). */
export interface FleetProjects {
  generatedAt?: string;
  tenants: {
    slug: string;
    mode?: string | null;
    sweptAt?: string | null;
    runnersInFlight?: number | null;
    boards: ProjectBoard[];
    unavailable?: string;
  }[];
  unavailable?: Record<string, string>;
}

/** Projects page model (scope `fleet:read`). */
export async function loadProjects(opts: HubClientOptions = {}): Promise<HubResult<FleetProjects>> {
  const res = await hubClient(opts).read<FleetProjects>('/api/fleet/projects', {
    scope: 'fleet:read',
  });
  if (!res.ok) return res;
  if (!Array.isArray(res.data.tenants))
    return { ok: false, status: 502, notice: 'Not available: the projects answer was malformed.' };
  return {
    ok: true,
    data: {
      ...res.data,
      tenants: res.data.tenants.map((t) => ({
        ...t,
        boards: Array.isArray(t.boards) ? t.boards : [],
      })),
    },
  };
}
