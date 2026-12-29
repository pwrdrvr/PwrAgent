import type {
  AutomationSavingsSummary, DreamingActor, DreamingCandidate, DreamingResult, DreamingSchedule,
} from "@pwragent/shared/automation-savings";
import {
  threadTodoActionProject, threadTodoBlockingItems, type ThreadTodo, type ThreadTodoStartedThread,
} from "@pwragent/shared/contracts/thread-todos";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import type { FactoryScopeFilter } from "./factory-scope-filter";
import type { DesktopApi } from "../../lib/desktop-api";
import { dreamingActorKey, dreamingProposal } from "../federation-activity/savings-dreaming";
import { isDreamingBuilderKey } from "../thread-todos/dreaming-builder";
import { formatFactoryError } from "./prepare-for-merge";

export type RankedProposal = DreamingCandidate & {
  projectKey?: string;
  targetProjectKey?: string;
  actor?: DreamingActor;
  sources?: (DreamingActor & { title: string })[];
  knowledge?: { citation: string; text: string }[];
  key: string;
  kind: "tool" | "script" | "skill";
  title: string;
  detail: string;
  plan: string;
  verification: string[];
  failures: number;
  retries: number;
  lastAt: number;
  status: "new" | "open" | "done" | "dismissed";
  todoId?: string;
  launched?: boolean;
};

export type StartedFix = ScanScope & {
  todoId: string;
  actor: DreamingActor;
  title: string;
  startedThread?: ThreadTodoStartedThread;
};
export type DreamingPreview = NonNullable<DreamingResult["preview"]> & ScanScope & {
  proposals?: RankedProposal[];
  coverage?: { eligible: number; read: number; failed: number; omitted: number };
};
export type Portfolio = {
  name: string;
  revision: number | string;
  members: { projectKey: string }[];
  partial?: boolean;
};
export type ScanScope = { projectKey?: string; targetProjectKey?: string };
export type ScopedSchedule = DreamingSchedule & ScanScope;
export type DreamingApi = DesktopApi & {
  readDreamingSchedules?: () => Promise<{ schedules: ScopedSchedule[]; truncated: boolean }>;
  readFactoryPortfolios?: () => Promise<{ groups: Portfolio[] }>;
};

// A portfolio alone says nothing about the owner's Dreaming script. Keep
// single-schedule owners on the original profile-only workflow.
export function supportsScopedDreaming(api: DreamingApi) {
  return Boolean(api.readFactoryPortfolios && api.readDreamingSchedules);
}

// Empty string explicitly means profile. Undefined is deliberately inert:
// even a removed project must not redirect a paid run to the whole profile.
export function dreamingScope(projects: readonly FactoryProjectOption[], filter?: FactoryScopeFilter) {
  if (!filter) return "";
  const excluded = new Set(filter.exclude);
  const keys = filter.include.length ? filter.include : projects.map(project => project.key);
  const selected = keys.filter(key => !excluded.has(key));
  if (selected.length !== 1) return undefined;
  return projects.find(project => project.key === selected[0] && !project.remoteOnly)?.key;
}

export function dreamingCount(cards: readonly ThreadTodo[], proposals: readonly RankedProposal[], projectKey?: string, targetProjectKey?: string) {
  const keys = new Set<string>();
  const ranked = new Set<string>();
  for (const proposal of proposals) {
    if (proposal.todoId) ranked.add(proposal.todoId);
    if (proposal.status !== "open" || !proposal.todoId || (projectKey && projectKey !== proposal.projectKey)
      || (targetProjectKey && targetProjectKey !== proposal.targetProjectKey)) continue;
    keys.add(proposal.key);
  }
  for (const card of cards) {
    if (card.status !== "open" || card.federationTarget || card.ownerKind || ranked.has(card.id)
      || targetProjectKey || (projectKey && threadTodoActionProject(card)?.key !== projectKey)) continue;
    if (isDreamingBuilderKey(card.key) || dreamingProposal(card)) keys.add(card.key ?? card.id);
  }
  return keys.size;
}

export type DreamingSnapshot = {
  scannedAt?: number;
  schedule?: ScopedSchedule;
  schedules: ScopedSchedule[];
  truncated: boolean;
  result?: DreamingResult & {
    startedFixes?: StartedFix[];
    last?: DreamingResult["last"] & ScanScope;
  };
  preview?: DreamingPreview;
  savings?: AutomationSavingsSummary;
  cards: ThreadTodo[];
  errors: string[];
  scheduleKnown: boolean;
};

// The last run can belong to an Agent other than the scheduled one. Never
// query the entire to-do inventory, or treat a viewer copy as a local card.
export async function readFactoryDreaming(
  api: DreamingApi, scan: boolean, projectKey?: string, targetProjectKey?: string, focusOwner?: DreamingActor, previous?: DreamingSnapshot,
): Promise<DreamingSnapshot> {
  const errors: string[] = [];
  async function read<T>(name: string, load: () => Promise<T>) {
    try {
      return await load();
    } catch (cause) {
      errors.push(name + " unavailable. " + formatFactoryError(cause, "Try Refresh."));
      return undefined;
    }
  }
  const [inventory, result, savings] = await Promise.all([
    read("Schedule", async () => {
      if (api.readDreamingSchedules) return api.readDreamingSchedules();
      if (!api.readDreamingSchedule) throw new Error("Update the owner to manage schedules.");
      const current = await api.readDreamingSchedule();
      return { schedules: current ? [current] : [], truncated: false };
    }),
    read(scan ? "Preview" : "Run history", async () => {
      if (!api.dreaming) throw new Error("Update the owner to use Dreaming.");
      const request = scan
        ? { action: "preview" as const, ...(projectKey ? { projectKey } : targetProjectKey ? { targetProjectKey } : {}) }
        : { action: "status" as const };
      const data = await api.dreaming(request);
      if (scan && !data.preview) errors.push("The owner returned no preview. Try Preview scan again.");
      return data;
    }),
    read("Savings", async () => {
      if (!api.readAutomationSavings) throw new Error("Update the owner to view savings.");
      return api.readAutomationSavings({ days: 7, baseline: "regular" });
    }),
  ]);
  const schedules: ScopedSchedule[] = inventory?.schedules ?? [];
  const truncated = inventory?.truncated ?? false;
  const schedule = schedules.find(row => row.projectKey === projectKey && row.targetProjectKey === targetProjectKey);
  const scheduleKnown = Boolean(inventory && (!truncated || schedule));
  let preview: DreamingPreview | undefined = result?.preview ?? previous?.preview;
  if (preview && (preview.projectKey !== projectKey || preview.targetProjectKey !== targetProjectKey)) {
    errors.push("The owner returned a different scan scope. Update the owner and preview again.");
    preview = undefined;
  }

  // The list of projects can be large. Read only the selected schedule,
  // last run and actors named by the bounded preview, once per Agent.
  const owners = new Map<string, DreamingActor>();
  for (const actor of [schedule, result?.last?.actor, focusOwner, ...(preview?.proposals ?? []).map(p => p.actor)]) {
    if (actor) owners.set(dreamingActorKey(actor), { backend: actor.backend, threadId: actor.threadId });
  }
  const pages = await Promise.all([...owners.values()].map(owner =>
    read("Proposals", () => readAgentCards(api, owner))));
  const cards = pages.flatMap(page => page ?? []);
  return { schedule, schedules, truncated, result, preview, savings, cards,
    scannedAt: result?.preview && preview ? Date.now() : previous?.scannedAt, errors: [...new Set(errors)], scheduleKnown };
}

async function readAgentCards(api: DesktopApi, owner: DreamingActor) {
  if (!api.listThreadTodos) throw new Error("Open the Agent’s to-dos in the main window.");
  const { todos } = await api.listThreadTodos({ ...owner, status: "open" });
  return todos.filter(card => !card.federationTarget && !card.ownerKind && card.status === "open"
    && card.backend === owner.backend && card.threadId === owner.threadId
    && (isDreamingBuilderKey(card.key) || dreamingProposal(card)));
}

// A stale preview never confers authority. Join to native cards by both
// identities, leaving unranked cards visible even after the sample rotates.
export function dreamingRows(cards: readonly ThreadTodo[], proposals: readonly RankedProposal[]) {
  const remaining = new Map(cards.map(card => [card.id, card]));
  const rows: { proposal?: RankedProposal; card?: ThreadTodo }[] = proposals.map(proposal => {
    const card = proposal.todoId ? remaining.get(proposal.todoId) : undefined;
    if (card && proposal.status === "open" && card.key === proposal.key && isDreamingBuilderKey(card.key)
      && (!proposal.actor || dreamingActorKey(proposal.actor) === dreamingActorKey(card))) {
      remaining.delete(card.id);
      return { proposal, card };
    }
    if (card) remaining.delete(card.id);
    return { proposal };
  });
  for (const card of remaining.values()) rows.push({ card });
  return rows;
}

export function worktreeBlock(card: ThreadTodo, projects: ReadonlyMap<string, FactoryProjectOption>) {
  if (card.status !== "open" || card.federationTarget || card.ownerKind || !isDreamingBuilderKey(card.key)
    || card.action?.type !== "start_thread" || card.action.workMode !== "worktree"
    || card.action.directorDestination || !card.action.prompt.trim()) {
    return "Open the original to-do to review its destination and action.";
  }
  if (!card.action.executionMode) return "Access not set. Run Dreaming again to refresh this proposal.";
  if (threadTodoBlockingItems(card).length) return "Complete the prerequisites in the Agent’s to-dos first.";
  const project = threadTodoActionProject(card);
  const local = project && projects.get(project.key);
  if (!local || local.remoteOnly || local.isGitRepository === false || local.path !== project?.path) {
    return "Track the destination Git checkout in Factory, then refresh.";
  }
  return undefined;
}

// Re-read after confirmation. A replaced prompt, project, or access choice
// requires a fresh review, even when the stable to-do id did not change.
export async function recheckCard(api: DesktopApi, card: ThreadTodo) {
  const fresh = (await readAgentCards(api, { backend: card.backend, threadId: card.threadId }))
    .find(row => row.id === card.id);
  if (!fresh || fresh.key !== card.key || fresh.updatedAt !== card.updatedAt
    || JSON.stringify(fresh.action) !== JSON.stringify(card.action)
    || JSON.stringify(threadTodoActionProject(fresh)) !== JSON.stringify(threadTodoActionProject(card))
    || fresh.dispatchDefaults?.threadExecutionMode !== card.dispatchDefaults?.threadExecutionMode) {
    throw new Error("This proposal changed. Refresh and review the current to-do.");
  }
  return fresh;
}

// Keep one publication boundary for initial status, explicit preview and
// post-action refresh. An earlier read must never restore a closed card.
export class DreamingReader {
  private revision = 0;
  private previous?: DreamingSnapshot;
  private scope?: string;

  cancel() {
    this.revision++;
  }

  async load(
    api: DreamingApi, scan: boolean, projectKey: string | undefined,
    publish: (data: DreamingSnapshot) => void, targetProjectKey?: string, focusOwner?: DreamingActor,
  ) {
    const ticket = ++this.revision;
    const scope = JSON.stringify([projectKey, targetProjectKey]);
    const data = await readFactoryDreaming(api, scan, projectKey, targetProjectKey, focusOwner,
      scope === this.scope ? this.previous : undefined);
    if (ticket === this.revision) {
      this.scope = scope;
      this.previous = data;
      publish(data);
    }
    return data;
  }
}

export function groupSummary(
  group: Portfolio, projects: ReadonlyMap<string, FactoryProjectOption>,
) {
  let known = 0;
  const keys = new Set<string>();
  for (const { projectKey } of group.members) {
    if (keys.has(projectKey)) continue;
    keys.add(projectKey);
    if (!projects.has(projectKey)) continue;
    known++;
  }
  return { keys, known, partial: group.partial || known !== keys.size };
}
