/**
 * Seed an install board from an InstallManifest. Idempotent: each card's stable
 * key is stored as `<!-- deploy-key: ... -->` in its description. A re-run adds
 * what is missing (lists, owner labels, cards, checklist items) and does not
 * create a second card for a key already on the board. dryRun only reads.
 */

import {
  cardDescription,
  DEPLOY_KEY_RE,
  type InstallManifest,
  type ManifestCard,
  OWNER_LABELS,
  type Owner,
} from './install-manifest.js';
import {
  addCardLabel,
  createBoard,
  createCard,
  createLabel,
  createList,
  createTask,
  createTaskList,
  getBoard,
  getCard,
  getProject,
} from './planka.js';
import {
  epicDescription,
  FIXED_LABELS,
  nextPosition,
  PLANNING_CARDS,
  PROJECT_LISTS,
  planningDescription,
  positions,
} from './template.js';
import type { TenantCreds } from './tenants.js';

export interface BoardCardView {
  id: string;
  name: string;
  description: string;
  listId: string;
  position: number | null;
  labelIds: string[];
  checklist: { id: string | null; items: string[] };
}

export interface BoardView {
  id: string;
  name: string;
  projectId: string;
  lists: { id: string; name: string; position: number | null }[];
  labels: { id: string; name: string; position: number | null }[];
  cards: BoardCardView[];
}

export interface SeedClient {
  listBoards(projectId: string): Promise<{ id: string; name: string; projectId: string }[]>;
  getBoard(boardId: string): Promise<BoardView>;
  createFromTemplate(projectId: string, name: string): Promise<BoardView>;
  createList(
    boardId: string,
    name: string,
    position: number,
  ): Promise<{ id: string; name: string; position: number }>;
  createLabel(
    boardId: string,
    name: string,
    color: string,
    position: number,
  ): Promise<{ id: string; name: string }>;
  createCard(
    listId: string,
    name: string,
    description: string,
    position: number,
  ): Promise<{ id: string }>;
  addLabel(cardId: string, labelId: string): Promise<void>;
  createTaskList(cardId: string, name: string, position: number): Promise<{ id: string }>;
  createTask(taskListId: string, name: string, position: number): Promise<{ id: string }>;
}

export interface SeedInput {
  customer: string;
  profile: string;
  projectId?: string;
  boardId?: string;
  dryRun: boolean;
}

export interface SeedResult {
  dryRun: boolean;
  written: boolean;
  customer: string;
  profile: string;
  profileTitle: string;
  sources: string[];
  board: {
    action: 'create' | 'reuse';
    id: string | null;
    name: string;
    projectId: string | null;
    template: 'project';
  };
  lists: { action: 'create' | 'reuse'; phase: string; name: string; id: string | null }[];
  labels: { action: 'create' | 'reuse'; name: string; id: string | null }[];
  cards: {
    action: 'create' | 'reuse';
    key: string;
    title: string;
    phase: string;
    list: string;
    owner: Owner;
    id: string | null;
    dependsOn: string[];
    checklist: { name: string; action: 'create' | 'reuse' }[];
    verify: { id: string } | null;
    listMismatch: boolean;
  }[];
  counts: { lists: number; labels: number; cards: number; tasks: number; labelAttachments: number };
}

const CUSTOMER_RE = /^[A-Za-z0-9][A-Za-z0-9 .'_-]{0,79}$/;

export function assertCustomer(customer: string): string {
  const name = String(customer ?? '')
    .trim()
    .replace(/\s+/g, ' ');
  if (!CUSTOMER_RE.test(name)) {
    throw new Error("customer must be 1-80 characters: letters, numbers, spaces, or . ' _ -");
  }
  return name;
}

export function boardNameFor(customer: string): string {
  return `Install · ${customer}`.slice(0, 200);
}

function keyOf(description: string | null | undefined): string | null {
  const match = DEPLOY_KEY_RE.exec(description ?? '');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  return match ? match[1]! : null;
}

function countCreates(
  cards: SeedResult['cards'],
  lists: SeedResult['lists'],
  labels: SeedResult['labels'],
  labelAttachments: number,
): SeedResult['counts'] {
  return {
    lists: lists.filter((row) => row.action === 'create').length,
    labels: labels.filter((row) => row.action === 'create').length,
    cards: cards.filter((row) => row.action === 'create').length,
    tasks: cards.reduce(
      (n, card) => n + card.checklist.filter((item) => item.action === 'create').length,
      0,
    ),
    labelAttachments,
  };
}

interface PlannedCard {
  phaseKey: string;
  phaseTitle: string;
  card: ManifestCard;
  found: BoardCardView | null;
}

function planRows(
  manifest: InstallManifest,
  view: BoardView | null,
): {
  planned: PlannedCard[];
  lists: SeedResult['lists'];
  labels: SeedResult['labels'];
  cards: SeedResult['cards'];
  labelAttached: boolean[];
} {
  const byKey = new Map<string, BoardCardView>();
  if (view) {
    for (const card of view.cards) {
      const key = keyOf(card.description);
      if (key && !byKey.has(key)) byKey.set(key, card);
    }
  }
  const labelIdByName = new Map((view?.labels ?? []).map((label) => [label.name, label.id]));
  const listByName = new Map((view?.lists ?? []).map((list) => [list.name, list]));
  const labelAttached: boolean[] = [];
  const lists: SeedResult['lists'] = manifest.spec.phases.map((phase) => {
    const existing = listByName.get(phase.title);
    return {
      action: existing ? 'reuse' : 'create',
      phase: phase.key,
      name: phase.title,
      id: existing?.id ?? null,
    };
  });
  const ownerNames = [
    ...new Set(
      manifest.spec.phases.flatMap((phase) =>
        phase.cards.map((card) => OWNER_LABELS[card.owner].name),
      ),
    ),
  ];
  const labels: SeedResult['labels'] = ownerNames.map((name) => {
    const existing = labelIdByName.get(name);
    return { action: existing ? 'reuse' : 'create', name, id: existing ?? null };
  });
  const planned: PlannedCard[] = [];
  const cards: SeedResult['cards'] = [];
  for (const phase of manifest.spec.phases) {
    const list = listByName.get(phase.title);
    for (const card of phase.cards) {
      const found = byKey.get(card.key) ?? null;
      const have = new Set(found?.checklist.items ?? []);
      const ownerLabelId = labelIdByName.get(OWNER_LABELS[card.owner].name);
      const attached = Boolean(found && ownerLabelId && found.labelIds.includes(ownerLabelId));
      labelAttached.push(attached);
      planned.push({ phaseKey: phase.key, phaseTitle: phase.title, card, found });
      cards.push({
        action: found ? 'reuse' : 'create',
        key: card.key,
        title: card.title,
        phase: phase.key,
        list: phase.title,
        owner: card.owner,
        id: found?.id ?? null,
        dependsOn: card.dependsOn,
        checklist: card.checklist.map((item) => ({
          name: item,
          action: have.has(item) ? 'reuse' : 'create',
        })),
        verify: card.verify ? { id: card.verify.id } : null,
        listMismatch: Boolean(found && (!list || found.listId !== list.id)),
      });
    }
  }
  return { planned, lists, labels, cards, labelAttached };
}

export async function seedInstall(
  manifest: InstallManifest,
  client: SeedClient | null,
  input: SeedInput,
): Promise<SeedResult> {
  const customer = assertCustomer(input.customer);
  if (input.profile !== manifest.metadata.name) {
    throw new Error(`profile ${input.profile} does not match manifest ${manifest.metadata.name}`);
  }
  const name = boardNameFor(customer);
  const titles = new Map<string, string>();
  for (const phase of manifest.spec.phases)
    for (const card of phase.cards) titles.set(card.key, card.title);

  let view: BoardView | null = null;
  let boardAction: 'create' | 'reuse' = 'create';
  if (input.boardId) {
    if (!client) throw new Error('reading a board needs a Planka client');
    view = await client.getBoard(input.boardId);
    if (input.projectId && view.projectId !== input.projectId)
      throw new Error('board is not in that project. No data was modified.');
    boardAction = 'reuse';
  } else if (input.projectId) {
    if (!client) throw new Error('reading a project needs a Planka client');
    const matches = (await client.listBoards(input.projectId)).filter(
      (board) => board.name === name,
    );
    if (matches.length > 1)
      throw new Error(
        `${matches.length} boards are named '${name}'. Pass boardId. No data was modified.`,
      );
    if (matches.length === 1) {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      view = await client.getBoard(matches[0]!.id);
      boardAction = 'reuse';
    }
  } else if (!input.dryRun) {
    throw new Error('projectId or boardId is required to seed a board. No data was modified.');
  }

  const drafted = planRows(manifest, view);
  const cards = drafted.cards;
  const base: SeedResult = {
    dryRun: input.dryRun,
    written: false,
    customer,
    profile: manifest.metadata.name,
    profileTitle: manifest.metadata.title,
    sources: manifest.metadata.sources ?? [],
    board: {
      action: boardAction,
      id: view?.id ?? null,
      name: view?.name ?? name,
      projectId: view?.projectId ?? input.projectId ?? null,
      template: 'project',
    },
    lists: drafted.lists,
    labels: drafted.labels,
    cards,
    counts: countCreates(
      cards,
      drafted.lists,
      drafted.labels,
      drafted.labelAttached.filter((attached) => !attached).length,
    ),
  };
  if (input.dryRun) return base;
  if (!client) throw new Error('seeding a board needs a Planka client');
  const projectId = input.projectId ?? view?.projectId;
  if (!projectId)
    throw new Error('projectId or boardId is required to seed a board. No data was modified.');

  if (!view) view = await client.createFromTemplate(projectId, name);
  const listByName = new Map(view.lists.map((list) => [list.name, list]));
  for (const row of drafted.lists) {
    if (row.action === 'reuse') continue;
    const created = await client.createList(view.id, row.name, nextPosition(view.lists));
    const list = { id: created.id, name: created.name, position: created.position };
    view.lists.push(list);
    listByName.set(list.name, list);
    row.id = list.id;
  }
  const labelByName = new Map(view.labels.map((label) => [label.name, label]));
  for (const row of drafted.labels) {
    if (row.action === 'reuse') continue;
    const spec = Object.values(OWNER_LABELS).find((item) => item.name === row.name);
    if (!spec) throw new Error(`no colour for label ${row.name}`);
    const position = nextPosition(view.labels);
    const created = await client.createLabel(view.id, spec.name, spec.color, position);
    const label = { id: created.id, name: created.name, position };
    view.labels.push(label);
    labelByName.set(created.name, label);
    row.id = created.id;
  }
  for (const row of drafted.planned) {
    const list = listByName.get(row.phaseTitle);
    if (!list) throw new Error(`list ${row.phaseTitle} was not created`);
    const label = labelByName.get(OWNER_LABELS[row.card.owner].name);
    if (!label) throw new Error(`label ${OWNER_LABELS[row.card.owner].name} was not created`);
    let cardId = row.found?.id ?? '';
    let checklistId = row.found?.checklist.id ?? null;
    let have = new Set(row.found?.checklist.items ?? []);
    if (!row.found) {
      const onList = view.cards.filter((card) => card.listId === list.id);
      const position = nextPosition(onList);
      const created = await client.createCard(
        list.id,
        row.card.title,
        cardDescription(row.card, titles),
        position,
      );
      cardId = created.id;
      const viewCard: BoardCardView = {
        id: cardId,
        name: row.card.title,
        description: cardDescription(row.card, titles),
        listId: list.id,
        position,
        labelIds: [],
        checklist: { id: null, items: [] },
      };
      view.cards.push(viewCard);
      row.found = viewCard;
    }
    if (!row.found.labelIds.includes(label.id)) {
      await client.addLabel(cardId, label.id);
      row.found.labelIds.push(label.id);
    }
    const missing = row.card.checklist.filter((item) => !have.has(item));
    if (missing.length) {
      if (!checklistId) {
        const created = await client.createTaskList(cardId, 'Checklist', 65536);
        checklistId = created.id;
        row.found.checklist.id = checklistId;
      }
      let position = (have.size + 1) * 65536;
      for (const item of missing) {
        await client.createTask(checklistId, item, position);
        position += 65536;
        have = new Set([...have, item]);
        row.found.checklist.items.push(item);
      }
    }
    const planned = cards.find((card) => card.key === row.card.key);
    if (planned) planned.id = cardId;
  }
  return {
    ...base,
    dryRun: false,
    written: true,
    board: { ...base.board, id: view.id, name: view.name, projectId: view.projectId },
    lists: drafted.lists,
    labels: drafted.labels,
    cards,
  };
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function checklistOf(doc: any): { id: string | null; items: string[] } {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const lists: any[] = doc?.included?.taskLists ?? [];
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const tasks: any[] = doc?.included?.tasks ?? [];
  const list = lists.find((item) => String(item?.name ?? '').toLowerCase() === 'checklist');
  if (!list) return { id: null, items: [] };
  return {
    id: String(list.id),
    items: tasks
      .filter((task) => String(task?.taskListId) === String(list.id))
      .map((task) => String(task?.name ?? '')),
  };
}

export async function readBoard(creds: TenantCreds, boardId: string): Promise<BoardView> {
  const doc = await getBoard(creds, boardId);
  const item = doc?.item ?? {};
  const included = doc?.included ?? {};
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const lists = (included.lists ?? []).map((list: any) => ({
    id: String(list.id),
    name: String(list.name ?? ''),
    position: typeof list.position === 'number' ? list.position : null,
  }));
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const labels = (included.labels ?? []).map((label: any) => ({
    id: String(label.id),
    name: String(label.name ?? ''),
    position: typeof label.position === 'number' ? label.position : null,
  }));
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const cardLabels: any[] = included.cardLabels ?? [];
  const cards: BoardCardView[] = [];
  for (const card of included.cards ?? []) {
    const full = await getCard(creds, String(card.id));
    cards.push({
      id: String(card.id),
      name: String(card.name ?? ''),
      description: String(card.description ?? full?.item?.description ?? ''),
      listId: String(card.listId ?? ''),
      position: typeof card.position === 'number' ? card.position : null,
      labelIds: cardLabels
        .filter((row) => String(row?.cardId) === String(card.id))
        .map((row) => String(row.labelId)),
      checklist: checklistOf(full),
    });
  }
  return {
    id: String(item.id ?? boardId),
    name: String(item.name ?? ''),
    projectId: String(item.projectId ?? ''),
    lists,
    labels,
    cards,
  };
}

/**
 * Planka adapter. `grantEditors` adds the same default board editors as
 * planka_create_board_from_template. The board itself is that template's
 * project kind (the seven project lists, fixed labels, EPIC, planning cards P1–P4);
 * phase lists and install cards are added on top.
 */
export function plankaSeedClient(
  creds: TenantCreds,
  grantEditors?: (projectId: string, boardId: string) => Promise<void>,
): SeedClient {
  return {
    async listBoards(projectId) {
      const project = await getProject(creds, projectId);
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      const boards: any[] = project?.included?.boards ?? [];
      return boards.map((board) => ({
        id: String(board.id),
        name: String(board.name ?? ''),
        projectId,
      }));
    },
    getBoard(boardId) {
      return readBoard(creds, boardId);
    },
    async createFromTemplate(projectId, name) {
      const project = await getProject(creds, projectId);
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      const existing: any[] = project?.included?.boards ?? [];
      const board = await createBoard(creds, projectId, name, nextPosition(existing));
      const boardId = String(board.id);
      const listPos = positions(PROJECT_LISTS.length);
      for (let i = 0; i < PROJECT_LISTS.length; i++)
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        await createList(creds, boardId, PROJECT_LISTS[i]!, listPos[i]!);
      const labelNames = Object.keys(FIXED_LABELS);
      const labelPos = positions(labelNames.length);
      const labels: Record<string, string> = {};
      for (let i = 0; i < labelNames.length; i++) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        labels[labelNames[i]!] = String(
          (
            await createLabel(
              creds,
              boardId,
              // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
              labelNames[i]!,
              // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
              FIXED_LABELS[labelNames[i]!]!,
              // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
              labelPos[i]!,
            )
          ).id,
        );
      }
      const created = await readBoard(creds, boardId);
      const backlog = created.lists[0];
      if (!backlog) throw new Error('template board has no lists');
      const epic = await createCard(creds, backlog.id, {
        name: `EPIC — ${name}`,
        description: epicDescription(name, {}),
        position: 65536,
      });
      if (labels.epic) await addCardLabel(creds, String(epic.id), labels.epic);
      const planPos = positions(PLANNING_CARDS.length + 1).slice(1);
      for (let i = 0; i < PLANNING_CARDS.length; i++) {
        const no = `P${i + 1}`;
        const card = await createCard(creds, backlog.id, {
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          name: PLANNING_CARDS[i]!,
          description: planningDescription(no, null, i === 0 ? [] : [`P${i}`]),
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          position: planPos[i]!,
        });
        if (labels.planning) await addCardLabel(creds, String(card.id), labels.planning);
      }
      if (grantEditors) await grantEditors(projectId, boardId);
      return readBoard(creds, boardId);
    },
    async createList(boardId, listName, position) {
      const created = await createList(creds, boardId, listName, position);
      return {
        id: String(created.id),
        name: String(created.name ?? listName),
        position: typeof created.position === 'number' ? created.position : position,
      };
    },
    async createLabel(boardId, labelName, color, position) {
      const created = await createLabel(creds, boardId, labelName, color, position);
      return { id: String(created.id), name: String(created.name ?? labelName) };
    },
    async createCard(listId, cardName, description, position) {
      const created = await createCard(creds, listId, { name: cardName, description, position });
      return { id: String(created.id) };
    },
    async addLabel(cardId, labelId) {
      await addCardLabel(creds, cardId, labelId);
    },
    async createTaskList(cardId, taskName, position) {
      const created = await createTaskList(creds, cardId, taskName, position);
      return { id: String(created.id) };
    },
    async createTask(taskListId, taskName, position) {
      const created = await createTask(creds, taskListId, taskName, position);
      return { id: String(created.id) };
    },
  };
}
