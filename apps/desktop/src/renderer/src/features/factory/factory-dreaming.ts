import type {
  AutomationSavingsSummary, DreamingActor, DreamingProposal, DreamingResult, DreamingSchedule, DreamingScope,
} from "@pwragent/shared/automation-savings";
import {
  newerDreamingFailure as newerFailure, oldDreamingScan, oldDreamingScope, sameDreamingScope,
} from "@pwragent/shared/automation-savings";
import {
  threadTodoActionProject, threadTodoBlockingItems, type ThreadTodo, type ThreadTodoStartedThread,
} from "@pwragent/shared/contracts/thread-todos";
import type { DreamingPortfolios } from "@pwragent/shared/factory-portfolio";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import type { FactoryScopeFilter } from "./factory-scope-filter";
import type { DesktopApi } from "../../lib/desktop-api";
import { dreamingActorKey, dreamingProposal } from "../federation-activity/savings-dreaming";
import { isDreamingBuilderKey } from "../thread-todos/dreaming-builder";
import { formatFactoryError } from "./prepare-for-merge";

export type RankedProposal = DreamingProposal;
export type StartedFix = DreamingScope & {
  todoId: string;
  actor: DreamingActor;
  title: string;
  startedThread?: ThreadTodoStartedThread;
};
export type DreamingPreview = NonNullable<DreamingResult["preview"]>;
export type Portfolio = DreamingPortfolios["groups"][number];
export type ScanScope = DreamingScope;
export type ScopedSchedule = DreamingSchedule;
export type DreamingApi = DesktopApi;

// A portfolio alone says nothing about the owner's Dreaming script. Keep
// single-schedule owners on the original profile-only workflow.
export function supportsScopedDreaming(api: DreamingApi) {
  return Boolean(api.readFactoryPortfolios && api.readDreamingSchedules);
}

// Empty string explicitly means profile. Undefined is deliberately inert:
// even a removed project must not redirect a paid run to the whole profile.
export function dreamingScope(projects: readonly FactoryProjectOption[], filter?: FactoryScopeFilter) {
  if (!projects.some(project => !project.remoteOnly)) return undefined;
  if (!filter) return "";
  const excluded = new Set(filter.exclude);
  const keys = filter.include.length ? filter.include : projects.map(project => project.key);
  const selected = keys.filter(key => !excluded.has(key));
  if (selected.length !== 1) {
    const included = new Set(selected);
    return included.size === projects.length && projects.every(p => included.has(p.key)) ? "" : undefined;
  }
  return projects.find(project => project.key === selected[0] && !project.remoteOnly)?.key;
}

// A retained preview can predate Undo. Only an exact owner-bound native
// card may override a dismissal. Completed launches stay terminal.
function joinableProposal(proposal: RankedProposal) {
  return proposal.status === "open" || (proposal.status === "dismissed" && !!proposal.actor);
}

export function dreamingCount(cards: readonly ThreadTodo[], proposals: readonly RankedProposal[], projectKey?: string, targetProjectKey?: string) {
  const keys = new Set<string>();
  const open = new Map(cards.filter(row => row.status === "open" && !row.federationTarget && !row.ownerKind)
    .map(row => [row.id, row]));
  for (const proposal of proposals) {
    if (!joinableProposal(proposal) || !proposal.todoId || (projectKey && projectKey !== proposal.projectKey)
      || (targetProjectKey && targetProjectKey !== proposal.targetProjectKey)) continue;
    const card = open.get(proposal.todoId);
    if (card?.key === proposal.key && (!proposal.actor || dreamingActorKey(proposal.actor) === dreamingActorKey(card))) {
      keys.add(proposal.key);
    }
  }
  return keys.size;
}

export type DreamingScan = ScanScope & {
  at: number;
  sampled: boolean;
  actor: DreamingActor;
  open: { key: string; todoId: string; actor: DreamingActor }[];
};

export function latestDreamingScan(
  result: { scans?: DreamingScan[] } | undefined, projectKey?: string, targetProjectKey?: string,
) {
  let latest: DreamingScan | undefined;
  for (const scan of result?.scans ?? []) {
    if (sameDreamingScope(scan, { projectKey, targetProjectKey })
      && (!latest || latest.at < scan.at)) latest = scan;
  }
  return latest;
}

export { newerFailure, oldDreamingScan };

export async function readScheduleInventory(api: DreamingApi) {
  if (api.readDreamingSchedules) return api.readDreamingSchedules();
  if (!api.readDreamingSchedule) throw new Error("Update the owner to manage schedules.");
  const current = await api.readDreamingSchedule();
  return { schedules: current ? [current] : [], truncated: false };
}

export function dreamingScanLabel(scan: DreamingScan, now: number, failed = false, schedules: ScopedSchedule[] = []) {
  return reviewCountLabel(new Set(scan.open.map(row => row.key)).size, scan.sampled,
    oldDreamingScope(scan, now, schedules, failed));
}

function reviewCountLabel(count: number, partial: boolean, old: boolean) {
  if (!count) return old ? "Old" : partial ? "Partial" : "0";
  return String(count) + (partial ? "+" : "") + (old ? " old" : "");
}

type ReviewSources = SourceEvidence & {
  todoId: string;
  key: string;
  actor: DreamingActor;
};

export type SourceEvidence = {
  sources: NonNullable<DreamingProposal["sources"]>;
  unavailable?: number;
};

// Source addresses are operator-local. Never infer them from text or join
// a different Agent's review just because it concerns the same finding.
export function reviewEvidence(records?: readonly ReviewSources[]) {
  const identity = (actor: DreamingActor, key: string, id: string) =>
    JSON.stringify([actor.backend, actor.threadId, key, id]);
  const saved = new Map(records?.map(row => [identity(row.actor, row.key, row.todoId), row]));
  return (card?: ThreadTodo, proposal?: RankedProposal): SourceEvidence | undefined => {
    if (card) {
      if (!card.key || card.status !== "open" || card.ownerKind || card.federationTarget) return;
      const row = saved.get(identity(card, card.key, card.id));
      if (row) return row;
      if (!proposal?.actor || proposal.key !== card.key || proposal.todoId !== card.id
        || dreamingActorKey(proposal.actor) !== dreamingActorKey(card)) return;
    }
    if (proposal?.sources) return { sources: proposal.sources };
  };
}

export type DreamingSnapshot = {
  scan?: DreamingScan;
  reviewOnly?: DreamingScan["open"];
  statusUnavailable?: boolean;
  scannedAt?: number;
  schedule?: ScopedSchedule;
  schedules: ScopedSchedule[];
  truncated: boolean;
  result?: DreamingResult & { reviewSources?: ReviewSources[] };
  preview?: DreamingPreview;
  savings?: AutomationSavingsSummary;
  cards: ThreadTodo[];
  errors: string[];
  scheduleKnown: boolean;
};

export function reviewSummary(data: DreamingSnapshot, now: number) {
  const { scan, preview, schedules, statusUnavailable, scannedAt } = data;
  const last = data.result?.last;
  if (scan) {
    const failed = statusUnavailable || newerFailure(scan, last);
    const count = new Set(scan.open.map(row => row.key)).size;
    const old = oldDreamingScope(scan, now, schedules, failed);
    return { label: reviewCountLabel(count, scan.sampled, old), count, partial: scan.sampled, old };
  }
  if (!preview) return { label: "–", count: undefined, partial: false, old: false };
  const coverage = preview.coverage;
  const partial = !!(preview.sampled || preview.omittedFindings || (coverage
    && (coverage.failed || coverage.omitted || coverage.read !== coverage.eligible)));
  const evidence = { projectKey: preview.projectKey, targetProjectKey: preview.targetProjectKey, at: scannedAt ?? 0 };
  const old = !!scannedAt && oldDreamingScope(evidence, now, schedules, statusUnavailable || newerFailure(evidence, last));
  const count = dreamingCount(data.cards, preview.proposals ?? [], preview.projectKey, preview.targetProjectKey)
    + new Set(data.reviewOnly?.map(row => row.key)).size;
  const unknown = !coverage || preview.sampled === undefined || data.errors.some(error => error.startsWith("Proposals ")
    || error.startsWith("Partial review list"));
  const label = !count && unknown && !partial && !old ? "–" : reviewCountLabel(count, partial || unknown, old);
  return { label, count, partial, old };
}

// The last run can belong to an Agent other than the scheduled one. Never
// query the entire to-do inventory, or treat a viewer copy as a local card.
export async function readFactoryDreaming(
  api: DreamingApi, scan: boolean, projectKey?: string, targetProjectKey?: string, focusOwner?: DreamingActor, previous?: DreamingSnapshot,
  isCurrent: () => boolean = () => true,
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
    read("Schedule", () => readScheduleInventory(api)),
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
  const schedule = schedules.find(row => sameDreamingScope(row, { projectKey, targetProjectKey }));
  const scheduleKnown = Boolean(inventory && (!truncated || schedule));
  const saved = latestDreamingScan(result, projectKey, targetProjectKey) ?? (!result ? previous?.scan : undefined);
  // Receipts use the run's start time, even if it finished after Preview.
  // Compare completed runs in this scope. Only legacy responses without
  // a receipt inventory need the viewer's preview time as a fallback.
  const observedAt = previous?.result?.scans
    ? latestDreamingScan(previous.result, projectKey, targetProjectKey)?.at
    : previous?.scannedAt;
  const newerRun = saved && (observedAt === undefined || saved.at > observedAt);
  let preview: DreamingPreview | undefined = result?.preview ?? (newerRun ? undefined : previous?.preview);
  if (preview && (preview.projectKey !== projectKey || preview.targetProjectKey !== targetProjectKey)) {
    errors.push("The owner returned a different scan scope. Update the owner and preview again.");
    preview = undefined;
  }

  // The list of projects can be large. Read only the selected schedule,
  // last run and actors named by the bounded preview, once per Agent.
  const owners = new Map<string, DreamingActor>();
  const receipt = preview ? undefined : saved;
  // The preview ranks builders only. Keep the last run’s review-only cards
  // for this exact scope, rechecking native state before counting them.
  const carry = preview ? (saved?.open ?? (!result?.scans ? previous?.scan?.open ?? previous?.reviewOnly : undefined))
    ?.filter(row => /^(?:correction-[a-f0-9]{64}|reflection-[a-f0-9]{16})$/.test(row.key)) : undefined;
  for (const actor of [focusOwner, schedule, result?.last?.actor, receipt?.actor,
    ...(carry ?? []).map(item => item.actor),
    ...(preview?.proposals ?? []).map(p => p.actor), ...(receipt?.open ?? []).map(item => item.actor)]) {
    if (actor && owners.size >= 8 && !owners.has(dreamingActorKey(actor))) {
      errors.push("Partial review list. Open the other Agents’ to-dos to inspect all findings.");
      break;
    }
    if (actor) owners.set(dreamingActorKey(actor), { backend: actor.backend, threadId: actor.threadId });
  }
  // A refresh can supersede a slow status read or the tab can unmount.
  // Don't start another round of IPC for a discarded snapshot.
  const pages = isCurrent() ? await Promise.all([...owners.values()].map(owner =>
    read("Proposals", () => readAgentCards(api, owner)))) : [];
  const cards = pages.flatMap(page => page ?? []);
  const byId = carry?.length ? new Map(cards.map(card => [card.id, card])) : undefined;
  const reviewOnly = carry?.filter(row => {
    const card = byId?.get(row.todoId);
    return card && card.key === row.key && !card.action && dreamingActorKey(row.actor) === dreamingActorKey(card);
  });
  return {
    schedule, schedules, truncated, result: result ?? previous?.result, statusUnavailable: !result,
    preview, savings, cards, scan: receipt, reviewOnly,
    scannedAt: result?.preview && preview ? Date.now() : preview ? previous?.scannedAt : undefined,
    errors: [...new Set(errors)], scheduleKnown,
  };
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
    if (card?.status === "open" && !card.ownerKind && !card.federationTarget && joinableProposal(proposal)
      && card.key === proposal.key && isDreamingBuilderKey(card.key)
      && (!proposal.actor || dreamingActorKey(proposal.actor) === dreamingActorKey(card))) {
      remaining.delete(card.id);
      return { proposal: proposal.status === "open" ? proposal : { ...proposal, status: "open" as const }, card };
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
      scope === this.scope ? this.previous : undefined, () => ticket === this.revision);
    if (ticket === this.revision) {
      this.scope = scope;
      this.previous = data;
      publish(data);
    }
    return data;
  }
}

export function groupSummary(
  group: Omit<Portfolio, "partial"> & { partial?: boolean }, projects: ReadonlyMap<string, FactoryProjectOption>,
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
