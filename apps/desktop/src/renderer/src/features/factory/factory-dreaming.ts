import type {
  AutomationSavingsSummary, DreamingActor, DreamingCandidate, DreamingResult, DreamingSchedule,
} from "@pwragent/shared/automation-savings";
import {
  threadTodoActionProject, threadTodoBlockingItems, type ThreadTodo,
} from "@pwragent/shared/contracts/thread-todos";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import type { DesktopApi } from "../../lib/desktop-api";
import { dreamingActor, dreamingProposal } from "../federation-activity/savings-dreaming";
import { formatFactoryError } from "./prepare-for-merge";

export type RankedProposal = DreamingCandidate & {
  projectKey?: string;
  targetProjectKey?: string;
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
};

export type DreamingPreview = NonNullable<DreamingResult["preview"]> & { proposals?: RankedProposal[] };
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
export type DreamingSnapshot = {
  schedule?: ScopedSchedule;
  schedules: ScopedSchedule[];
  truncated: boolean;
  result?: DreamingResult;
  preview?: DreamingPreview;
  savings?: AutomationSavingsSummary;
  cards: ThreadTodo[];
  errors: string[];
  scheduleKnown: boolean;
};

// The last run can belong to an Agent other than the scheduled one. Never
// query the entire to-do inventory, or treat a viewer copy as a local card.
export async function readFactoryDreaming(api: DreamingApi, scan: boolean, projectKey?: string, targetProjectKey?: string): Promise<DreamingSnapshot> {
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
  const owner = dreamingActor({ last: result?.last?.actor ?? schedule });
  const cards = owner && await read("Proposals", () => readAgentCards(api, owner));
  return { schedule, schedules, truncated, result, preview: result?.preview, savings, cards: cards ?? [], errors, scheduleKnown };
}

async function readAgentCards(api: DesktopApi, owner: DreamingActor) {
  if (!api.listThreadTodos) throw new Error("Open the Agent’s to-dos in the main window.");
  const { todos } = await api.listThreadTodos({ ...owner, status: "open" });
  return todos.filter(card => !card.federationTarget && !card.ownerKind && card.status === "open"
    && card.backend === owner.backend && card.threadId === owner.threadId
    && (card.key?.startsWith("dream-build-") || dreamingProposal(card)));
}

// A stale preview never confers authority. Join to native cards by both
// identities, leaving unranked cards visible even after the sample rotates.
export function dreamingRows(cards: readonly ThreadTodo[], proposals: readonly RankedProposal[]) {
  const remaining = new Map(cards.map(card => [card.id, card]));
  const rows: { proposal?: RankedProposal; card?: ThreadTodo }[] = proposals.map(proposal => {
    const card = proposal.todoId ? remaining.get(proposal.todoId) : undefined;
    if (card && proposal.status === "open" && card.key === proposal.key && card.key.startsWith("dream-build-")) {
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
  if (card.status !== "open" || card.federationTarget || card.ownerKind || !card.key?.startsWith("dream-build-")
    || card.action?.type !== "start_thread" || card.action.workMode !== "worktree"
    || card.action.directorDestination || !card.action.prompt.trim()) {
    return "Open the original to-do to review its destination and action.";
  }
  if (threadTodoBlockingItems(card).length) return "Complete the prerequisites in the Agent’s to-dos first.";
  const project = threadTodoActionProject(card);
  const local = project && projects.get(project.key);
  if (!local || local.remoteOnly || local.isGitRepository === false || local.path !== project?.path) {
    return "Choose a tracked Git checkout in the Agent’s to-do, then refresh.";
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

  cancel() {
    this.revision++;
  }

  async load(
    api: DreamingApi, scan: boolean, projectKey: string | undefined,
    publish: (data: DreamingSnapshot) => void, targetProjectKey?: string,
  ) {
    const ticket = ++this.revision;
    const data = await readFactoryDreaming(api, scan, projectKey, targetProjectKey);
    if (ticket === this.revision) publish(data);
  }
}

export function groupSummary(
  group: Portfolio, projects: ReadonlyMap<string, FactoryProjectOption>, counts?: ReadonlyMap<string, number>,
) {
  let known = 0;
  let items = 0;
  const keys = new Set<string>();
  for (const { projectKey } of group.members) {
    if (keys.has(projectKey)) continue;
    keys.add(projectKey);
    if (!projects.has(projectKey)) continue;
    known++;
    items += counts?.get(projectKey) ?? 0;
  }
  return { keys, known, items, partial: group.partial || known !== keys.size };
}
