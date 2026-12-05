import { federatedThreadIdentityKey } from "./contracts/federation";
import {
  buildThreadIdentityKey,
  type NavigationThreadSummary,
  type PrLifecycleState,
} from "./contracts/navigation";
import {
  threadTodoThreadKey,
  type ThreadTodo,
  type ThreadTodoStatus,
} from "./contracts/thread-todos";

export const DEFAULT_STALE_TODO_IDLE_AFTER_TERMINAL_PR_MS = 24 * 60 * 60 * 1000;
/** Grace period before an all-checked checklist on an ordinary active thread is marked stale, so ticking the last checkbox never yanks the card away before clicking Done. */
export const DEFAULT_STALE_COMPLETED_CHECKLIST_GRACE_MS = 5 * 60 * 1000;

export type ThreadTodoStalenessReasonCode =
  | "all_steps_checked"
  | "thread_archived"
  | "thread_locked"
  | "thread_settled"
  | "terminal_prs_idle";

export interface ThreadTodoStalenessPrSummary {
  number: number;
  lifecycleState?: PrLifecycleState;
  mergedAt?: number;
  closedAt?: number;
  url?: string;
}

export interface ThreadTodoStalenessThreadContext {
  /** Owner-qualified key matching `threadTodoThreadKey(todo)`. */
  threadKey: string;
  /** True while the thread has an active turn, sub-agent, background task, or optimistic turn. */
  running: boolean;
  locked?: boolean;
  archived?: boolean;
  settled?: boolean;
  updatedAt?: number;
  prs?: readonly ThreadTodoStalenessPrSummary[];
}

export interface ThreadTodoStalenessAssessment {
  stale: boolean;
  reasonCode?: ThreadTodoStalenessReasonCode;
  /** Crisp 1-line human-readable reason shown in the Likely stale tray. */
  reason?: string;
  /** Suggested resolution when tidying: `"done"` when all steps are checked, `"dismissed"` otherwise. */
  suggestedResolution?: Exclude<ThreadTodoStatus, "open">;
  /** Elapsed ms used for age display when available. */
  ageMs?: number;
}

export interface StaleThreadTodoEntry {
  todo: ThreadTodo;
  assessment: Required<Pick<ThreadTodoStalenessAssessment, "stale" | "reasonCode" | "reason" | "suggestedResolution">> & {
    ageMs?: number;
  };
}

export interface ThreadTodoStalenessPartition {
  active: ThreadTodo[];
  stale: StaleThreadTodoEntry[];
}

export interface ClassifyThreadTodoStalenessOptions {
  now: number;
  /** Idle duration after attached PR(s) reach terminal state before leftover unchecked cards are marked stale. */
  idleAfterTerminalPrMs?: number;
  /** Grace duration before an all-checked checklist without locked/archived/settled/terminal-PR signals is marked stale. */
  completedChecklistGraceMs?: number;
  /** Card ids the operator explicitly marked "Keep active". */
  keepActiveIds?: ReadonlySet<string>;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function formatCompactAge(ageMs: number): string {
  const clamped = Math.max(0, ageMs);
  if (clamped >= DAY_MS) {
    return `${Math.floor(clamped / DAY_MS)}d`;
  }
  if (clamped >= HOUR_MS) {
    return `${Math.floor(clamped / HOUR_MS)}h`;
  }
  const minutes = Math.max(1, Math.floor(clamped / 60_000));
  return `${minutes}m`;
}

function isLivePrActionOffer(todo: Pick<ThreadTodo, "kind" | "action" | "ciApprovals">): boolean {
  return (
    todo.action?.type === "merge_pull_request"
    || todo.action?.type === "start_review"
    || todo.kind === "merge"
    || todo.kind === "review"
    || (todo.ciApprovals !== undefined && todo.ciApprovals.length > 0)
  );
}

/**
 * Extracts the owner-qualified staleness key for a `NavigationThreadSummary`,
 * matching `threadTodoThreadKey(todo)` for both local and federated threads.
 */
export function navigationThreadStalenessKey(
  thread: Pick<NavigationThreadSummary, "id" | "source" | "federation">,
): string {
  return thread.federation?.ref
    ? federatedThreadIdentityKey(thread.federation.ref)
    : buildThreadIdentityKey(thread.source, thread.id);
}

/**
 * Projects a loaded `NavigationThreadSummary` into the minimal staleness context.
 * Pure, zero I/O, zero allocations beyond the returned object.
 */
export function threadTodoStalenessContextFromNavigationThread(
  thread: Pick<
    NavigationThreadSummary,
    | "id"
    | "source"
    | "federation"
    | "threadStatus"
    | "hasActiveSubAgent"
    | "hasBackgroundTasks"
    | "optimisticActiveTurn"
    | "lock"
    | "archivedAt"
    | "settledAt"
    | "updatedAt"
    | "prs"
  >,
): ThreadTodoStalenessThreadContext {
  const running = (
    thread.threadStatus === "active"
    || thread.hasActiveSubAgent === true
    || thread.hasBackgroundTasks === true
    || thread.optimisticActiveTurn !== undefined
  );
  return {
    threadKey: navigationThreadStalenessKey(thread),
    running,
    ...(thread.lock ? { locked: true } : {}),
    ...(thread.archivedAt !== undefined ? { archived: true } : {}),
    ...(thread.settledAt !== undefined ? { settled: true } : {}),
    ...(thread.updatedAt !== undefined ? { updatedAt: thread.updatedAt } : {}),
    ...(thread.prs && thread.prs.length > 0 ? { prs: thread.prs } : {}),
  };
}

/**
 * Builds an `O(T)` lookup map from already-loaded navigation threads.
 */
export function buildThreadStalenessContextMap(
  threads: readonly Pick<
    NavigationThreadSummary,
    | "id"
    | "source"
    | "federation"
    | "threadStatus"
    | "hasActiveSubAgent"
    | "hasBackgroundTasks"
    | "optimisticActiveTurn"
    | "lock"
    | "archivedAt"
    | "settledAt"
    | "updatedAt"
    | "prs"
  >[],
): Map<string, ThreadTodoStalenessThreadContext> {
  const map = new Map<string, ThreadTodoStalenessThreadContext>();
  for (let i = 0; i < threads.length; i += 1) {
    const context = threadTodoStalenessContextFromNavigationThread(threads[i]!);
    map.set(context.threadKey, context);
  }
  return map;
}

function summarizeThreadPrs(prs: readonly ThreadTodoStalenessPrSummary[] | undefined): {
  hasOpenPr: boolean;
  allPrsTerminal: boolean;
  latestTerminalPr?: ThreadTodoStalenessPrSummary;
  latestTerminalAt?: number;
} {
  if (!prs || prs.length === 0) {
    return { hasOpenPr: false, allPrsTerminal: false };
  }
  let hasOpenPr = false;
  let latestTerminalPr: ThreadTodoStalenessPrSummary | undefined;
  let latestTerminalAt = 0;

  for (let i = 0; i < prs.length; i += 1) {
    const pr = prs[i]!;
    if (pr.lifecycleState !== "merged" && pr.lifecycleState !== "closed") {
      hasOpenPr = true;
      continue;
    }
    const ts = pr.lifecycleState === "merged" ? (pr.mergedAt ?? pr.closedAt ?? 0) : (pr.closedAt ?? pr.mergedAt ?? 0);
    if (
      !latestTerminalPr
      || ts > latestTerminalAt
      || (ts === latestTerminalAt && pr.lifecycleState === "merged" && latestTerminalPr.lifecycleState !== "merged")
    ) {
      latestTerminalPr = pr;
      latestTerminalAt = ts;
    }
  }

  return {
    hasOpenPr,
    allPrsTerminal: !hasOpenPr && latestTerminalPr !== undefined,
    ...(latestTerminalPr ? { latestTerminalPr } : {}),
    ...(latestTerminalAt > 0 ? { latestTerminalAt } : {}),
  };
}

/**
 * Deterministic, pure classifier for open thread to-do cards against already-loaded
 * thread and pull-request state. Performs zero I/O and zero SQLite writes.
 *
 * Hard safety guards (never classified stale):
 * - Already-resolved cards (`status !== "open"`).
 * - Cards marked "Keep active" by the operator.
 * - Cards whose owning thread is actively running a turn.
 * - `merge_pull_request` / `start_review` / `ci_approval` offers for a still-open PR
 *   (or when PR status is unknown on a non-archived thread).
 * - Any card on a thread with an open non-terminal PR unless 100% of its checklist
 *   steps are checked (and it is not a live PR action offer).
 */
export function classifyThreadTodoStaleness(
  todo: ThreadTodo,
  thread: ThreadTodoStalenessThreadContext | undefined,
  options: ClassifyThreadTodoStalenessOptions,
): ThreadTodoStalenessAssessment {
  if (todo.status !== "open") return { stale: false };
  if (options.keepActiveIds?.has(todo.id)) return { stale: false };
  if (thread?.running) return { stale: false };

  const now = options.now;
  const idleThresholdMs = options.idleAfterTerminalPrMs ?? DEFAULT_STALE_TODO_IDLE_AFTER_TERMINAL_PR_MS;
  const completedGraceMs = options.completedChecklistGraceMs ?? DEFAULT_STALE_COMPLETED_CHECKLIST_GRACE_MS;

  const items = todo.items ?? [];
  const totalItems = items.length;
  let checkedItems = 0;
  for (let i = 0; i < totalItems; i += 1) {
    if (items[i]!.checked) checkedItems += 1;
  }
  const uncheckedItems = totalItems - checkedItems;
  const allChecked = totalItems > 0 && checkedItems === totalItems;

  const prInfo = summarizeThreadPrs(thread?.prs);
  const prOffer = isLivePrActionOffer(todo);

  // Hard safety guard: live PR offers (merge/review/CI approval) stay active while any
  // attached PR is open (or when PR state is unknown on a non-archived thread).
  if (prOffer) {
    if (prInfo.hasOpenPr) return { stale: false };
    if (!prInfo.allPrsTerminal && !thread?.archived) return { stale: false };
  }

  // Hard safety guard: never hide a card with an open non-terminal PR unless 100% of
  // its checklist steps are checked (or the owning thread itself was archived).
  if (prInfo.hasOpenPr && !allChecked && !thread?.archived) {
    return { stale: false };
  }

  const cardUpdatedAt = todo.updatedAt || todo.createdAt || 0;
  const cardAgeMs = cardUpdatedAt > 0 && now > cardUpdatedAt ? now - cardUpdatedAt : undefined;
  const ageSuffix = cardAgeMs !== undefined && cardAgeMs >= HOUR_MS ? ` · ${formatCompactAge(cardAgeMs)}` : "";
  const terminalPrTag = prInfo.allPrsTerminal && prInfo.latestTerminalPr
    ? `PR #${prInfo.latestTerminalPr.number} ${prInfo.latestTerminalPr.lifecycleState === "merged" ? "merged" : "closed"}`
    : undefined;

  // 1. All checklist steps checked (especially plan checklists left open at N of N).
  // When the thread is locked/archived/settled or its PRs are terminal, classify
  // immediately; on an ordinary idle thread, allow a brief grace window so ticking
  // the last checkbox interactively does not yank the card away before clicking Done.
  if (allChecked) {
    const hasTerminalSignal = Boolean(
      thread?.locked || thread?.archived || thread?.settled || prInfo.allPrsTerminal,
    );
    const elapsedSinceUpdate = cardUpdatedAt > 0 && now >= cardUpdatedAt ? now - cardUpdatedAt : completedGraceMs;
    if (hasTerminalSignal || elapsedSinceUpdate >= completedGraceMs) {
      const stepsLabel = totalItems === 1 ? "All 1 step checked" : `All ${totalItems} steps checked`;
      const reason = terminalPrTag && thread?.locked
        ? `${stepsLabel} · ${terminalPrTag} · thread locked`
        : terminalPrTag
          ? `${stepsLabel} · ${terminalPrTag}${ageSuffix}`
          : thread?.locked
            ? `${stepsLabel} · thread locked${ageSuffix}`
            : `${stepsLabel}${ageSuffix}`;
      return {
        stale: true,
        reasonCode: "all_steps_checked",
        reason,
        suggestedResolution: "done",
        ...(cardAgeMs !== undefined ? { ageMs: cardAgeMs } : {}),
      };
    }
  }

  // 2. Owning thread archived.
  if (thread?.archived) {
    return {
      stale: true,
      reasonCode: "thread_archived",
      reason: terminalPrTag ? `${terminalPrTag} · thread archived` : `Thread archived${ageSuffix}`,
      suggestedResolution: "dismissed",
      ...(cardAgeMs !== undefined ? { ageMs: cardAgeMs } : {}),
    };
  }

  // 3. Owning thread locked (with no open PRs and no running turn).
  if (thread?.locked) {
    return {
      stale: true,
      reasonCode: "thread_locked",
      reason: terminalPrTag ? `${terminalPrTag} · thread locked` : `Thread locked${ageSuffix}`,
      suggestedResolution: "dismissed",
      ...(cardAgeMs !== undefined ? { ageMs: cardAgeMs } : {}),
    };
  }

  // 4. Owning thread settled (with no open PRs and no running turn).
  if (thread?.settled) {
    return {
      stale: true,
      reasonCode: "thread_settled",
      reason: terminalPrTag ? `${terminalPrTag} · thread settled` : `Thread settled${ageSuffix}`,
      suggestedResolution: "dismissed",
      ...(cardAgeMs !== undefined ? { ageMs: cardAgeMs } : {}),
    };
  }

  // 5. All attached PRs are terminal (merged/closed) and the thread has been idle past threshold.
  if (prInfo.allPrsTerminal && prInfo.latestTerminalPr) {
    const idleAnchor = Math.max(
      prInfo.latestTerminalAt ?? 0,
      thread?.updatedAt ?? 0,
      cardUpdatedAt,
    );
    const idleMs = idleAnchor > 0 && now > idleAnchor ? now - idleAnchor : 0;
    if (idleMs >= idleThresholdMs) {
      const verb = prInfo.latestTerminalPr.lifecycleState === "merged" ? "merged" : "closed";
      const ageText = formatCompactAge(idleMs);
      const tail = uncheckedItems > 0
        ? ` · ${uncheckedItems} unchecked ${uncheckedItems === 1 ? "item" : "items"}`
        : "";
      return {
        stale: true,
        reasonCode: "terminal_prs_idle",
        reason: `PR #${prInfo.latestTerminalPr.number} ${verb} ${ageText} ago${tail}`,
        suggestedResolution: "dismissed",
        ageMs: idleMs,
      };
    }
  }

  return { stale: false };
}

/**
 * Partitions open to-dos into `active` and `stale` in strict `O(T + C)` time.
 * Preserves input order within each bucket.
 */
export function partitionThreadTodosByStaleness(
  todos: readonly ThreadTodo[],
  threads: ReadonlyMap<string, ThreadTodoStalenessThreadContext> | readonly ThreadTodoStalenessThreadContext[],
  options: ClassifyThreadTodoStalenessOptions,
): ThreadTodoStalenessPartition {
  const threadMap: ReadonlyMap<string, ThreadTodoStalenessThreadContext> = Array.isArray(threads)
    ? new Map(threads.map((context) => [context.threadKey, context]))
    : (threads as ReadonlyMap<string, ThreadTodoStalenessThreadContext>);

  const active: ThreadTodo[] = [];
  const stale: StaleThreadTodoEntry[] = [];

  for (let i = 0; i < todos.length; i += 1) {
    const todo = todos[i]!;
    const context = threadMap.get(threadTodoThreadKey(todo));
    const assessment = classifyThreadTodoStaleness(todo, context, options);
    if (assessment.stale && assessment.reasonCode && assessment.reason && assessment.suggestedResolution) {
      stale.push({
        todo,
        assessment: {
          stale: true,
          reasonCode: assessment.reasonCode,
          reason: assessment.reason,
          suggestedResolution: assessment.suggestedResolution,
          ...(assessment.ageMs !== undefined ? { ageMs: assessment.ageMs } : {}),
        },
      });
    } else {
      active.push(todo);
    }
  }

  return { active, stale };
}
