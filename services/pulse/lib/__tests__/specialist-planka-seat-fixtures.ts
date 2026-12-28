// Specialist rows with a Planka seat proposal, as the Control API registry returns them (identifiers and status only).
export const ASK = 'Ana: let marketing move its own cards';
const base = { spec: { name: 'Marketing', modelTier: 'plan', dataAccess: ['workspace'] } };

export const SEAT_ROWS = [
  // A new seat whose only waiting item is the identity: pending, nothing live.
  {
    id: 'newseat',
    status: 'pending',
    ...base,
    proposal: { plankaSeat: { boards: ['101', '102'] }, plankaSeatRequestedBy: ASK },
  },
  // An active seat asking for one more board: the proposal is on row.proposal, the live grant on row.spec.
  {
    id: 'widen',
    status: 'active',
    spec: { ...base.spec, plankaSeat: { boards: ['101'] } },
    plankaSeat: {
      status: 'active',
      boards: ['101'],
      secretSlot: 'int--planka--acme--SEAT_WIDEN_API_KEY',
    },
    proposal: { plankaSeat: { boards: ['101', '103'] }, plankaSeatRequestedBy: ASK },
  },
  {
    id: 'narrow',
    status: 'active',
    spec: { ...base.spec, plankaSeat: { boards: ['101', '102'] } },
    plankaSeat: { status: 'active', boards: ['101', '102'] },
    proposal: { plankaSeat: { boards: ['101'] }, extraTools: ['crm/crm_search'] },
  },
  {
    id: 'remove',
    status: 'active',
    spec: { ...base.spec, plankaSeat: { boards: ['104'] } },
    plankaSeat: { status: 'active', boards: ['104'] },
    proposal: { plankaSeat: null, extraTools: ['crm/crm_search'] },
  },
  {
    id: 'same',
    status: 'active',
    spec: { ...base.spec, plankaSeat: { boards: ['105'] } },
    plankaSeat: { status: 'active', boards: ['105'] },
    proposal: { plankaSeat: { boards: ['105'] }, extraTools: ['crm/crm_search'] },
  },
];

/** Section text of one seat's decision block in rendered HTML, up to its decision button. */
export function decisionBlock(html: string, id: string): string {
  const start = html.indexOf(`<h2 class="text-lg font-semibold">${id}</h2>`);
  if (start < 0) return '';
  const end = html.indexOf(`data-decision="${id}"`, start);
  return html.slice(start, end < 0 ? undefined : end);
}

export function expectSeatSummaries(
  html: string,
  expect: (v: unknown) => {
    toContain: (s: string) => void;
    not: { toContain: (s: string) => void; toMatch: (r: RegExp) => void };
    toMatch: (r: RegExp) => void;
  },
) {
  const q = (s: string) => s.replace(/"/g, '&quot;');
  expect(decisionBlock(html, 'newseat')).toContain(
    q(`Planka seat identity: board editor on 101, 102 (new identity) — asked: "${ASK}"`),
  );
  expect(decisionBlock(html, 'widen')).toContain(
    q(`Planka seat identity: board editor on 101, 103 (adds 103) — asked: "${ASK}"`),
  );
  expect(decisionBlock(html, 'narrow')).toContain('board editor on 101 (removes 102)');
  expect(decisionBlock(html, 'remove')).toContain('remove Planka seat identity (boards 104)');
  expect(decisionBlock(html, 'same')).not.toContain('Planka seat identity');
  expect(decisionBlock(html, 'same')).toContain('crm/crm_search');
  expect(html).toContain('active (boards 101)');
  expect(html).not.toMatch(/SEAT_WIDEN|int--planka|API_KEY/);
}
