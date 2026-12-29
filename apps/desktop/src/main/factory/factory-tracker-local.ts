import { isDreamingBuilderKey } from "@pwragent/shared/automation-savings";
import type {
  FactoryTracker,
  FactoryTrackerFetchByIdsInput,
  FactoryTrackerFetchCandidatesInput,
  FactoryTrackerFetchResult,
  FactoryTrackerWorkItem,
} from "@pwragent/owner-core/factory-tracker";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import {
  threadTodoBlockingItems,
  type ThreadTodo,
} from "@pwragent/shared/contracts/thread-todos";
import type {
  FactoryDeliveryLoopIssueInput,
  FactoryDeliveryLoopState,
} from "@pwragent/shared/factory-delivery-loop";
import type { HydratedLocalWorkItem } from "./factory-delivery-loop-github";

function shortStableHash(value: string): string {
  // Deterministic 32-bit FNV-1a hash formatted as 8 uppercase hex chars so
  // IDs sharing a common prefix (e.g. "todo-abc-1" vs "todo-abc-2") never collide.
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).toUpperCase().padStart(8, "0");
}

function todoMatchesProject(
  card: ThreadTodo,
  projectKey: string,
  repositoryKeys?: ReadonlySet<string>,
): boolean {
  const cardProject = card.targetProject ?? card.sourceProject;
  if (!cardProject) return false;
  if (cardProject.key === projectKey) return true;
  const repoKey = cardProject.repositoryKey?.trim().toLowerCase();
  if (repoKey && repositoryKeys && repositoryKeys.has(repoKey)) return true;
  return false;
}

export function hydrateLocalTodosAsDeliveryLoopItems(input: {
  projectKey: string;
  repositoryKeys?: ReadonlySet<string>;
  todos: readonly ThreadTodo[];
  persistedIssues: readonly FactoryDeliveryLoopIssueInput[];
}): HydratedLocalWorkItem[] {
  const trackedByTodoId = new Map<string, FactoryDeliveryLoopIssueInput>();
  for (const persisted of input.persistedIssues) {
    if (persisted.source !== "local_todo") continue;
    const todoId = persisted.sourceTodoId
      ?? (persisted.id.startsWith("local-todo:") ? persisted.id.slice("local-todo:".length) : undefined);
    if (todoId) trackedByTodoId.set(todoId, persisted);
  }

  const seenTodoIds = new Set<string>();
  const items: HydratedLocalWorkItem[] = [];
  for (const card of input.todos) {
    // Dreaming repairs are proposals for an explicit operator start only.
    if (card.action?.type === "merge_pull_request" || isDreamingBuilderKey(card.key)) continue;
    if (!todoMatchesProject(card, input.projectKey, input.repositoryKeys)) continue;

    const trackedPersisted = trackedByTodoId.get(card.id);
    const eligibleOpen = (card.status === undefined || card.status === "open")
      && card.action?.type === "start_thread";
    if (!eligibleOpen && !trackedPersisted) continue;
    seenTodoIds.add(card.id);

    let state: FactoryDeliveryLoopState = "backlog";
    let forceStateOverride = false;
    if (card.status === "done") {
      state = "done";
      forceStateOverride = true;
    } else if (card.status === "dismissed") {
      state = "canceled";
      forceStateOverride = true;
    }

    const blockingItems = threadTodoBlockingItems(card);
    const prereqBlockers = blockingItems.map((prereq, idx) => ({
      id: `todo-prereq:${card.id}:${prereq.id}`,
      key: `PREREQ-${idx + 1}`,
      state: "todo" as const,
    }));
    const preservedExternalBlockers = (trackedPersisted?.blockedBy ?? []).filter(
      (ref) => !ref.id.startsWith("todo-prereq:"),
    );
    const blockedBy = [...prereqBlockers, ...preservedExternalBlockers];

    const key = trackedPersisted?.key ?? `TODO-${shortStableHash(card.id)}`;
    const description = card.action?.type === "start_thread"
      ? card.action.prompt
      : card.detail;
    const sourceThreadUrl = card.backend && card.threadId
      ? buildThreadUrl({ backend: card.backend, threadId: card.threadId })
      : undefined;

    items.push({
      id: `local-todo:${card.id}`,
      key,
      title: card.title,
      ...(description?.trim() ? { description: description.trim().slice(0, 16_384) } : {}),
      source: "local_todo",
      sourceTodoId: card.id,
      ...(sourceThreadUrl ? { sourceThreadUrl } : {}),
      state,
      forceStateOverride,
      labels: trackedPersisted?.labels ?? [],
      updatedAt: card.updatedAt ?? card.createdAt,
      blockedBy,
      preflightStatus: "skipped",
    });
  }

  // If a previously tracked local_todo card was deleted from ThreadTodo storage,
  // transition it to canceled so any running turn is interrupted and its worktree cleaned up.
  for (const [todoId, persisted] of trackedByTodoId) {
    if (seenTodoIds.has(todoId)) continue;
    if (persisted.state === "done" || persisted.state === "canceled" || persisted.state === "duplicate") {
      continue;
    }
    items.push({
      id: persisted.id,
      key: persisted.key,
      title: persisted.title,
      ...(persisted.description ? { description: persisted.description } : {}),
      source: "local_todo",
      sourceTodoId: todoId,
      ...(persisted.sourceThreadUrl ? { sourceThreadUrl: persisted.sourceThreadUrl } : {}),
      state: "canceled",
      forceStateOverride: true,
      labels: persisted.labels,
      ...(persisted.branchName ? { branchName: persisted.branchName } : {}),
      updatedAt: persisted.updatedAt,
      blockedBy: persisted.blockedBy,
      preflightStatus: persisted.preflightStatus,
    });
  }

  return items;
}

export function hydratedLocalItemToTrackerWorkItem(item: HydratedLocalWorkItem): FactoryTrackerWorkItem {
  return {
    id: item.id,
    key: item.key,
    title: item.title,
    ...(item.description ? { description: item.description } : {}),
    source: item.source,
    kind: item.source === "local_todo" ? "todo" : "brief",
    ...(item.sourceTodoId ? { sourceTodoId: item.sourceTodoId } : {}),
    ...(item.sourceThreadUrl ? { sourceThreadUrl: item.sourceThreadUrl } : {}),
    state: item.state,
    ...(item.forceStateOverride ? { forceStateOverride: true } : {}),
    labels: [...item.labels],
    ...(item.branchName ? { branchName: item.branchName } : {}),
    priority: 2,
    updatedAt: item.updatedAt,
    blockedBy: item.blockedBy.map((ref) => ({ ...ref })),
    preflightStatus: item.preflightStatus ?? "skipped",
  };
}

export function persistedLocalBriefToTrackerWorkItem(
  issue: FactoryDeliveryLoopIssueInput,
): FactoryTrackerWorkItem {
  return {
    id: issue.id,
    key: issue.key,
    title: issue.title,
    ...(issue.description ? { description: issue.description } : {}),
    source: issue.source === "local_todo" ? "local_todo" : "local_brief",
    kind: issue.source === "local_todo" ? "todo" : "brief",
    ...(issue.sourceTodoId ? { sourceTodoId: issue.sourceTodoId } : {}),
    ...(issue.sourceThreadUrl ? { sourceThreadUrl: issue.sourceThreadUrl } : {}),
    state: issue.state,
    labels: [...issue.labels],
    ...(issue.branchName ? { branchName: issue.branchName } : {}),
    priority: 2,
    updatedAt: issue.updatedAt,
    blockedBy: issue.blockedBy.map((ref) => ({ ...ref })),
    ...(issue.parentId ? { parent: { id: issue.parentId, key: issue.parentKey ?? issue.parentId, state: "todo" } } : {}),
    preflightStatus: issue.preflightStatus ?? "skipped",
  };
}

export interface LocalFactoryTrackerOptions {
  /** Lists local and/or federated PwrAgent ThreadTodo cards. */
  listTodos?: (input: { projectKey: string; signal: AbortSignal }) => Promise<readonly ThreadTodo[]> | readonly ThreadTodo[];
  /** Alternative pre-hydrated local work-item loader (e.g. legacy wiring seam). */
  listLocalWorkItems?: (input: {
    projectKey: string;
    persistedIssues: readonly FactoryDeliveryLoopIssueInput[];
    signal: AbortSignal;
  }) => Promise<HydratedLocalWorkItem[]>;
  /** Optional repository keys belonging to `projectKey` for federated ThreadTodo matching. */
  resolveRepositoryKeys?: (projectKey: string) => Promise<ReadonlySet<string> | undefined> | ReadonlySet<string> | undefined;
  onTransition?: (input: {
    projectKey: string;
    issueId: string;
    issueKey: string;
    source: "local_todo" | "local_brief";
    sourceTodoId?: string;
    previousState?: FactoryDeliveryLoopState;
    nextState: FactoryDeliveryLoopState;
    reason: string;
  }) => Promise<void>;
  onEscalation?: (input: {
    projectKey: string;
    issueId: string;
    issueKey: string;
    source: "local_todo" | "local_brief";
    sourceTodoId?: string;
    reason: string;
  }) => Promise<void>;
  onComment?: (input: {
    projectKey: string;
    issueId: string;
    issueKey: string;
    source: "local_todo" | "local_brief";
    sourceTodoId?: string;
    body: string;
  }) => Promise<void>;
  onLabel?: (input: {
    projectKey: string;
    issueId: string;
    issueKey: string;
    source: "local_todo" | "local_brief";
    sourceTodoId?: string;
    label?: string;
    duplicateOf?: string;
  }) => Promise<void>;
}

/**
 * Unified `FactoryTracker` adapter for local and federated PwrAgent work items
 * (`local_todo` ThreadTodo cards + `local_brief` local work items). Requires
 * zero external tracker connections.
 */
export function createLocalFactoryTracker(options: LocalFactoryTrackerOptions = {}): FactoryTracker {
  async function loadAllLocalItems(input: {
    projectKey: string;
    persistedIssues: readonly FactoryDeliveryLoopIssueInput[];
    signal: AbortSignal;
  }): Promise<FactoryTrackerWorkItem[]> {
    let hydrated: HydratedLocalWorkItem[] = [];
    if (options.listLocalWorkItems) {
      hydrated = await options.listLocalWorkItems(input);
    } else if (options.listTodos) {
      const [todos, repositoryKeys] = await Promise.all([
        options.listTodos({ projectKey: input.projectKey, signal: input.signal }),
        options.resolveRepositoryKeys?.(input.projectKey),
      ]);
      hydrated = hydrateLocalTodosAsDeliveryLoopItems({
        projectKey: input.projectKey,
        ...(repositoryKeys ? { repositoryKeys } : {}),
        todos,
        persistedIssues: input.persistedIssues,
      });
    }

    const items: FactoryTrackerWorkItem[] = [];
    const seenIds = new Set<string>();
    for (const local of hydrated) {
      if (seenIds.has(local.id)) continue;
      seenIds.add(local.id);
      items.push(hydratedLocalItemToTrackerWorkItem(local));
    }

    for (const persisted of input.persistedIssues) {
      if (persisted.source !== "local_brief" && persisted.source !== "local_todo") continue;
      if (seenIds.has(persisted.id)) continue;
      seenIds.add(persisted.id);
      items.push(persistedLocalBriefToTrackerWorkItem(persisted));
    }

    return items;
  }

  return {
    kind: "local",

    async isAvailable(): Promise<boolean> {
      return true;
    },

    async fetchCandidates(input: FactoryTrackerFetchCandidatesInput): Promise<FactoryTrackerFetchResult> {
      const items = await loadAllLocalItems({
        projectKey: input.projectKey,
        persistedIssues: input.persistedIssues,
        signal: input.signal,
      });
      return {
        items,
        complete: true,
        warnings: [],
      };
    },

    async fetchByIds(input: FactoryTrackerFetchByIdsInput): Promise<FactoryTrackerFetchResult> {
      const wanted = new Set(input.ids.map((id) => id.trim()).filter(Boolean));
      if (wanted.size === 0) {
        return { items: [], complete: true, warnings: [] };
      }
      const all = await loadAllLocalItems({
        projectKey: input.projectKey,
        persistedIssues: input.persistedIssues ?? [],
        signal: input.signal,
      });
      const matched = all.filter((item) => wanted.has(item.id) || wanted.has(item.key));
      return {
        items: matched,
        complete: true,
        warnings: [],
      };
    },

    async transitionState(input): Promise<void> {
      const source: "local_todo" | "local_brief" = input.source === "local_todo" ? "local_todo" : "local_brief";
      await options.onTransition?.({
        projectKey: input.projectKey,
        issueId: input.issueId,
        issueKey: input.issueKey,
        source,
        ...(input.sourceTodoId ? { sourceTodoId: input.sourceTodoId } : {}),
        previousState: input.previousState,
        nextState: input.nextState,
        reason: input.reason,
      });
    },

    async postComment(input): Promise<void> {
      const source: "local_todo" | "local_brief" = input.source === "local_todo" ? "local_todo" : "local_brief";
      if (input.isEscalation && options.onEscalation) {
        await options.onEscalation({
          projectKey: input.projectKey,
          issueId: input.issueId,
          issueKey: input.issueKey,
          source,
          ...(input.sourceTodoId ? { sourceTodoId: input.sourceTodoId } : {}),
          reason: input.escalationReason ?? input.body,
        });
        return;
      }
      await options.onComment?.({
        projectKey: input.projectKey,
        issueId: input.issueId,
        issueKey: input.issueKey,
        source,
        ...(input.sourceTodoId ? { sourceTodoId: input.sourceTodoId } : {}),
        body: input.body,
      });
    },

    async applyLabel(input): Promise<void> {
      if (!input.label && !input.duplicateOf) return;
      const source: "local_todo" | "local_brief" = input.source === "local_todo" ? "local_todo" : "local_brief";
      await options.onLabel?.({
        projectKey: input.projectKey,
        issueId: input.issueId,
        issueKey: input.issueKey,
        source,
        ...(input.sourceTodoId ? { sourceTodoId: input.sourceTodoId } : {}),
        ...(input.label ? { label: input.label } : {}),
        ...(input.duplicateOf ? { duplicateOf: input.duplicateOf } : {}),
      });
    },
  };
}
