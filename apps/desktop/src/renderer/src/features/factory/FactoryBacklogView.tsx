import { useMemo, useRef, useState } from "react";
import {
  threadTodoBlockingItems,
  type ThreadTodo,
} from "@pwragent/shared/contracts/thread-todos";
import {
  partitionThreadTodosByStaleness,
  type ThreadTodoStalenessThreadContext,
} from "@pwragent/shared/thread-todo-staleness";
import type {
  FactoryDeliveryLoopCommand,
  FactoryDeliveryLoopIssueInput,
  FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import {
  CheckIcon,
  GitHubIcon,
  HandoffIcon,
  LightningIcon,
  MoreHorizontalIcon,
  TodoIcon,
} from "../../icons";
import { Select } from "../../components/Select";
import type { DesktopApi } from "../../lib/desktop-api";
import { openExternalUrl } from "../../lib/open-external-url";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { formatRelativeTime } from "../navigation/thread-time";
import { useThreadTodoFullAccessGate, withSeenExecutionMode } from "../thread-todos/useThreadTodoFullAccessGate";
import { StaleTodosTray } from "../thread-todos/StaleTodosTray";
import { useStaleTodoKeepActiveIds } from "../thread-todos/stale-todo-keep-active";

const EMPTY_BACKLOG_STALENESS_MAP: ReadonlyMap<string, ThreadTodoStalenessThreadContext> = new Map();
import type { FactoryDeliveryLoopCommandOutcome } from "./FactoryDeliveryLoopPanel";
import { FactoryRepoPill } from "./FactoryQueueView";
import {
  buildBacklogStartRequest,
  formatBacklogContinueAfterStatus,
  todoOwnerKey,
  type BacklogStartHostOption,
} from "./factory-federation-todos";
import { formatFactoryError, threadTodoUrl } from "./prepare-for-merge";

type BacklogSourceFilter = "all" | "todo" | "linear" | "github";

export interface UnifiedBacklogRow {
  id: string;
  origin: "todo" | "linear" | "github";
  originLabel: string;
  projectKey?: string;
  projectLabel?: string;
  title: string;
  ageMs?: number;
  ready: boolean;
  dependencyLabel: string;
  stopLine: string;
  todo?: ThreadTodo;
  issue?: FactoryDeliveryLoopIssueInput;
  externalUrl?: string;
}

function BacklogRowMenu(props: {
  row: UnifiedBacklogRow;
  onPromote?: () => void;
  onDismiss?: () => void;
  onOpenThread?: () => void;
  onOpenExternal?: () => void;
}) {
  const { row, onPromote, onDismiss, onOpenThread, onOpenExternal } = props;
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useMenuNavigation({
    open,
    menuRef,
    triggerRef,
    onClose: () => setOpen(false),
  });

  if (!onPromote && !onDismiss && !onOpenThread && !onOpenExternal) return null;

  return (
    <div className="factory-brow-menu-wrap">
      <button
        ref={triggerRef}
        type="button"
        className="button button--ghost factory-icon-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`More actions for ${row.title}`}
        onClick={() => setOpen((value) => !value)}
      >
        <MoreHorizontalIcon size={15} />
      </button>
      {open ? (
        <div ref={menuRef} className="factory-brow-menu" role="menu" tabIndex={-1}>
          {onPromote ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onPromote();
              }}
            >
              Promote to Brief
            </button>
          ) : null}
          {onOpenThread ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onOpenThread();
              }}
            >
              Open source thread
            </button>
          ) : null}
          {onOpenExternal ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onOpenExternal();
              }}
            >
              Open in {row.origin === "linear" ? "Linear" : "GitHub"}
            </button>
          ) : null}
          {onDismiss ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onDismiss();
              }}
            >
              Dismiss
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export interface FactoryBacklogViewProps {
  scope: "all" | string;
  /** When true, `todos` are already filtered for the active project (including federated repositoryKey matches). */
  preFiltered?: boolean;
  projects: readonly FactoryProjectOption[];
  todos: readonly ThreadTodo[];
  peerLabels?: ReadonlyMap<string, string>;
  disconnectedInstanceIds?: ReadonlySet<string>;
  localInstanceId?: string;
  localMachineLabel?: string;
  startHostOptions: readonly BacklogStartHostOption[];
  deliveryLoopSnapshot?: FactoryDeliveryLoopSnapshot;
  deliveryLoopBusy?: boolean;
  onDeliveryLoopCommand?: (
    command: FactoryDeliveryLoopCommand,
  ) => Promise<FactoryDeliveryLoopCommandOutcome | boolean | void>;
  desktopApi?: DesktopApi;
  onPromoteToBrief?: (card: ThreadTodo) => void;
  onOpenThread: (reference: string) => void;
  onOpenDeliveryLoopSettings: () => void;
  onTodosRefresh?: () => void;
  /** Optional loaded thread staleness context map (zero I/O, zero SQLite writes). */
  threadStalenessByKey?: ReadonlyMap<string, ThreadTodoStalenessThreadContext>;
}

export function FactoryBacklogView(props: FactoryBacklogViewProps) {
  const {
    scope,
    preFiltered,
    projects,
    todos,
    peerLabels,
    disconnectedInstanceIds,
    localInstanceId,
    localMachineLabel,
    startHostOptions,
    deliveryLoopSnapshot,
    deliveryLoopBusy,
    onDeliveryLoopCommand,
    desktopApi,
    onPromoteToBrief,
    onOpenThread,
    onOpenDeliveryLoopSettings,
    onTodosRefresh,
    threadStalenessByKey,
  } = props;

  const [filter, setFilter] = useState<BacklogSourceFilter>("all");
  const [dispatchedIds, setDispatchedIds] = useState<Record<string, boolean>>({});
  const [doneIds, setDoneIds] = useState<Record<string, boolean>>({});
  const [selectedHostByTodoId, setSelectedHostByTodoId] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string>();
  const [actionError, setActionError] = useState("");
  const [staleBusy, setStaleBusy] = useState(false);
  const [staleError, setStaleError] = useState<string>();
  const { keepActiveIds, markKeepActive } = useStaleTodoKeepActiveIds();
  const fullAccessGate = useThreadTodoFullAccessGate({ desktopApi });

  const projectLabelByKey = useMemo(
    () => new Map(projects.map((p) => [p.key, p.label])),
    [projects],
  );

  const backlogTodos = useMemo(() => {
    const eligible: ThreadTodo[] = [];
    for (const card of todos) {
      if (card.status && card.status !== "open") continue;
      if (doneIds[card.id]) continue;
      // Merge-PR to-dos are handled directly in Queue; keep start_thread, send_message, and other to-dos here.
      if (card.action?.type === "merge_pull_request") continue;
      const cardProject = card.targetProject ?? card.sourceProject;
      const projectKey = cardProject?.key;
      if (!preFiltered && scope !== "all" && projectKey && projectKey !== scope) continue;
      eligible.push(card);
    }
    return eligible;
  }, [doneIds, preFiltered, scope, todos]);

  const stalenessPartition = useMemo(
    () => partitionThreadTodosByStaleness(
      backlogTodos,
      threadStalenessByKey ?? EMPTY_BACKLOG_STALENESS_MAP,
      { now: Date.now(), keepActiveIds },
    ),
    [backlogTodos, keepActiveIds, threadStalenessByKey],
  );

  const rows = useMemo<UnifiedBacklogRow[]>(() => {
    const list: UnifiedBacklogRow[] = [];

    for (const card of stalenessPartition.active) {
      const remoteInstanceId = card.federationTarget?.scope === "remote"
        ? card.federationTarget.instanceId
        : undefined;
      const hostLabel = remoteInstanceId
        ? (peerLabels?.get(remoteInstanceId) ?? remoteInstanceId)
        : (localMachineLabel ?? "This machine");
      const stale = Boolean(remoteInstanceId && disconnectedInstanceIds?.has(remoteInstanceId));
      const continueStatus = formatBacklogContinueAfterStatus(card);
      const blockers = threadTodoBlockingItems(card);
      const ready = !continueStatus.gated && blockers.length === 0 && !stale;
      const cardProject = card.targetProject ?? card.sourceProject;
      const projectKey = cardProject?.key;
      const projectLabel = cardProject?.label ?? (projectKey ? projectLabelByKey.get(projectKey) : undefined);

      const stopLine = stale
        ? `${hostLabel} is disconnected · Reconnect to act on its owning host`
        : card.action?.type === "send_message"
          ? "Message to thread · Stops at its reply"
          : card.action?.type === "start_thread"
            ? `New worktree · ${projectLabel ?? "Project"} · Stops at Human Review`
            : "Decision · Review in thread or mark done";

      list.push({
        id: `todo:${card.id}`,
        origin: "todo",
        originLabel: `To-do · ${hostLabel}`,
        projectKey,
        projectLabel,
        title: card.title,
        ageMs: card.updatedAt ?? card.createdAt,
        ready,
        dependencyLabel: stale
          ? `${hostLabel} offline`
          : continueStatus.gated
            ? continueStatus.label
            : blockers.length > 0
              ? `${blockers.length} ${blockers.length === 1 ? "blocker" : "blockers"}`
              : "Ready",
        stopLine,
        todo: card,
      });
    }

    if (deliveryLoopSnapshot) {
      const loopProjectLabel = projectLabelByKey.get(deliveryLoopSnapshot.projectKey);
      if (scope === "all" || scope === deliveryLoopSnapshot.projectKey) {
        for (const issue of deliveryLoopSnapshot.issues) {
          if (issue.state === "done") continue;
          const isGithub = /^#\d+$/.test(issue.key);
          const origin: "linear" | "github" = isGithub ? "github" : "linear";
          const firstBlocker = issue.blockedBy[0];
          const ready = !firstBlocker;
          list.push({
            id: `loop:${issue.id}`,
            origin,
            originLabel: isGithub ? `Issue ${issue.key}` : `Linear ${issue.key}`,
            projectKey: deliveryLoopSnapshot.projectKey,
            projectLabel: loopProjectLabel,
            title: issue.title,
            ageMs: issue.updatedAt,
            ready,
            dependencyLabel: firstBlocker
              ? `Waiting on ${firstBlocker.key}`
              : "Ready",
            stopLine: `New worktree · ${loopProjectLabel ?? "Project"} · Stops at Human Review`,
            issue,
          });
        }
      }
    }

    list.sort((a, b) => {
      if (a.ready !== b.ready) return a.ready ? -1 : 1;
      return (a.ageMs ?? 0) - (b.ageMs ?? 0) || a.id.localeCompare(b.id);
    });
    return list;
  }, [
    deliveryLoopSnapshot,
    disconnectedInstanceIds,
    doneIds,
    localMachineLabel,
    peerLabels,
    preFiltered,
    projectLabelByKey,
    scope,
    todos,
  ]);

  const visibleRows = useMemo(
    () => rows.filter((row) => filter === "all" || row.origin === filter),
    [filter, rows],
  );

  async function dispatchTodo(card: ThreadTodo) {
    if (!desktopApi?.runThreadTodoAction || busyId) return;
    setActionError("");
    const ownerKey = todoOwnerKey(card);
    const preferred = selectedHostByTodoId[card.id];
    const defaultHost = preferred && startHostOptions.some((opt) => opt.key === preferred)
      ? preferred
      : startHostOptions.some((opt) => opt.key === ownerKey)
        ? ownerKey
        : (startHostOptions[0]?.key ?? ownerKey);
    const request = card.action?.type === "start_thread"
      ? buildBacklogStartRequest({
        card,
        targetHostKey: defaultHost,
        localInstanceId,
      })
      : { id: card.id, ...(card.federationTarget ? { federationTarget: card.federationTarget } : {}) };
    const seen = withSeenExecutionMode(card, undefined);
    const run = async () => {
      setBusyId(`todo:${card.id}`);
      try {
        await desktopApi.runThreadTodoAction!({
          ...request,
          ...(seen?.seenExecutionMode ? { seenExecutionMode: seen.seenExecutionMode } : {}),
          ...(seen?.seenNativeAccessMode ? { seenNativeAccessMode: seen.seenNativeAccessMode } : {}),
        });
        setDispatchedIds((prev) => ({ ...prev, [`todo:${card.id}`]: true }));
        onTodosRefresh?.();
      } catch (cause) {
        setActionError(formatFactoryError(cause, "Could not dispatch to-do item."));
      } finally {
        setBusyId(undefined);
      }
    };
    await fullAccessGate.gateRun(card, seen, run);
  }

  async function resolveTodo(card: ThreadTodo, status: "done" | "dismissed", allowOpenItems = false) {
    if (!desktopApi?.resolveThreadTodo || busyId) return;
    setBusyId(`todo:${card.id}`);
    setActionError("");
    try {
      await desktopApi.resolveThreadTodo({
        id: card.id,
        status,
        ...(allowOpenItems ? { allowOpenItems: true } : {}),
        ...(card.federationTarget ? { federationTarget: card.federationTarget } : {}),
      });
      setDoneIds((prev) => ({ ...prev, [card.id]: true }));
      onTodosRefresh?.();
    } catch (cause) {
      setActionError(formatFactoryError(cause, status === "done" ? "Could not resolve to-do item." : "Could not dismiss to-do item."));
    } finally {
      setBusyId(undefined);
    }
  }

  async function dispatchLoopIssue(row: UnifiedBacklogRow) {
    if (!onDeliveryLoopCommand || !deliveryLoopSnapshot || !row.issue) return;
    setBusyId(row.id);
    setActionError("");
    try {
      const outcome = await onDeliveryLoopCommand({
        action: "evaluate_tick",
        projectKey: deliveryLoopSnapshot.projectKey,
        issues: [row.issue],
      });
      if (outcome === false) {
        setActionError(`Could not dispatch ${row.issue.key}. Check Delivery loop settings.`);
        return;
      }
      if (outcome && typeof outcome === "object") {
        if (!outcome.ok) {
          setActionError(outcome.error || `Could not dispatch ${row.issue.key}.`);
          return;
        }
        const snap = outcome.snapshot;
        const updatedIssue = snap.issues.find((entry) => entry.id === row.issue!.id);
        const plannedAction = snap.lastTick?.actions.find((entry) => entry.issueId === row.issue!.id);
        const actuallyDispatched = !snap.lastTick?.dryRun && Boolean(
          updatedIssue?.liveTask?.status === "running"
          || updatedIssue?.state === "in_progress"
          || plannedAction?.action.startsWith("dispatch_"),
        );
        if (!actuallyDispatched) {
          if (snap.lastTick?.dryRun || snap.config.mode === "dry_run") {
            setActionError(`Delivery loop is in dry-run mode — enable Live mode in Delivery loop settings to dispatch ${row.issue.key}.`);
          } else if (plannedAction?.reason) {
            setActionError(`${row.issue.key} was not dispatched: ${plannedAction.reason}`);
          } else {
            setActionError(`${row.issue.key} was not dispatched. Check Delivery loop settings or concurrency caps.`);
          }
          return;
        }
      }
      setDispatchedIds((prev) => ({ ...prev, [row.id]: true }));
    } catch (cause) {
      setActionError(formatFactoryError(cause, "Could not dispatch delivery-loop issue."));
    } finally {
      setBusyId(undefined);
    }
  }

  return (
    <div className="factory-backlog" data-testid="factory-backlog">
      <div className="factory-backlog__bar">
        <div className="factory-segmented factory-segmented--sm" role="tablist" aria-label="Backlog source">
          {([
            ["all", "All"],
            ["todo", "To-dos"],
            ["linear", "Linear"],
            ["github", "GitHub"],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={filter === key}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="button button--ghost factory-btn--sm factory-backlog__settings-btn"
          onClick={onOpenDeliveryLoopSettings}
        >
          Delivery loop settings
        </button>
      </div>

      {actionError ? <p className="factory-banner" role="alert">{actionError}</p> : null}

      <div className="factory-backlog__list" role="list">
        {visibleRows.length === 0 ? (
          <div className="factory-backlog__empty">
            <h3>Backlog is clear</h3>
            <p>
              Deferred to-dos and connected Linear or GitHub issues appear here for one-click dispatch into isolated worktrees.
            </p>
          </div>
        ) : (
          visibleRows.map((row) => {
            const dispatched = Boolean(
              dispatchedIds[row.id]
              || (row.issue && (row.issue.liveTask?.status === "running" || row.issue.state === "in_progress")),
            );
            const isBusy = busyId === row.id || Boolean(row.issue && deliveryLoopBusy);
            const sourceThreadUrl = row.todo ? threadTodoUrl(row.todo) : undefined;
            return (
              <div key={row.id} className="factory-brow" role="listitem">
                <div className="factory-brow__main">
                  <div className="factory-brow__meta">
                    <span className="factory-brow__origin">
                      {row.origin === "todo" ? (
                        <TodoIcon size={12} />
                      ) : row.origin === "linear" ? (
                        <LightningIcon size={12} />
                      ) : (
                        <GitHubIcon size={12} />
                      )}
                      {row.originLabel}
                    </span>
                    {scope === "all" && row.projectLabel ? <FactoryRepoPill label={row.projectLabel} /> : null}
                    {row.ageMs ? <span className="factory-num">{formatRelativeTime(row.ageMs)}</span> : null}
                    <span className="factory-brow__dep" data-ready={row.ready ? "true" : "false"}>
                      {row.dependencyLabel}
                    </span>
                  </div>
                  <div className="factory-brow__title">{row.title}</div>
                  <div className="factory-brow__stop">
                    <HandoffIcon size={12} />
                    <span>{row.stopLine}</span>
                  </div>
                </div>
                <div className="factory-brow__act">
                  {row.todo?.action?.type === "start_thread" && startHostOptions.length > 1 && !dispatched ? (
                    <Select
                      className="factory-brow__host"
                      aria-label={`Start host for ${row.title}`}
                      value={
                        selectedHostByTodoId[row.todo.id]
                        && startHostOptions.some((opt) => opt.key === selectedHostByTodoId[row.todo!.id])
                          ? selectedHostByTodoId[row.todo.id]!
                          : (startHostOptions.some((opt) => opt.key === todoOwnerKey(row.todo!))
                            ? todoOwnerKey(row.todo!)
                            : startHostOptions[0]?.key ?? "")
                      }
                      options={startHostOptions.map((opt) => ({ value: opt.key, label: opt.label }))}
                      onChange={(val) => {
                        setSelectedHostByTodoId((prev) => ({ ...prev, [row.todo!.id]: val }));
                      }}
                    />
                  ) : null}
                  {dispatched ? (
                    <span className="factory-rail-row__receipt">
                      <CheckIcon size={13} />
                      Dispatched · in Board
                    </span>
                  ) : row.todo && !row.todo.action ? (
                    desktopApi?.resolveThreadTodo ? (
                      <button
                        type="button"
                        className="button button--secondary factory-btn--sm"
                        disabled={isBusy || !row.ready}
                        onClick={() => void resolveTodo(row.todo!, "done")}
                      >
                        {isBusy ? "Saving…" : "Mark done"}
                      </button>
                    ) : null
                  ) : (
                    <button
                      type="button"
                      className={row.ready ? "button button--primary factory-btn--sm" : "button button--secondary factory-btn--sm"}
                      disabled={isBusy || !row.ready || (row.todo ? !desktopApi?.runThreadTodoAction : !onDeliveryLoopCommand)}
                      onClick={() => {
                        if (row.todo) void dispatchTodo(row.todo);
                        else void dispatchLoopIssue(row);
                      }}
                    >
                      {isBusy ? "Dispatching…" : row.ready ? "Dispatch" : "Waiting"}
                    </button>
                  )}
                  <BacklogRowMenu
                    row={row}
                    onPromote={row.todo && onPromoteToBrief ? () => onPromoteToBrief(row.todo!) : undefined}
                    onDismiss={row.todo && desktopApi?.resolveThreadTodo ? () => void resolveTodo(row.todo!, "dismissed") : undefined}
                    onOpenThread={sourceThreadUrl ? () => onOpenThread(sourceThreadUrl) : undefined}
                    onOpenExternal={row.externalUrl ? () => openExternalUrl(row.externalUrl!) : undefined}
                  />
                  {!row.todo && !row.externalUrl ? <span className="factory-brow__menu-spacer" aria-hidden="true" /> : null}
                </div>
              </div>
            );
          })
        )}
      </div>

      {stalenessPartition.stale.length > 0 && (filter === "all" || filter === "todo") ? (
        <StaleTodosTray
          entries={stalenessPartition.stale}
          busy={staleBusy}
          error={staleError}
          testId="factory-backlog-stale-tray"
          getThreadTitle={(todo) => todo.threadTitle}
          onTidyAll={() => {
            if (!desktopApi?.resolveThreadTodosBatch && !desktopApi?.resolveThreadTodo) return;
            setStaleBusy(true);
            setStaleError(undefined);
            void (async () => {
              try {
                const items = stalenessPartition.stale.map(({ todo, assessment }) => ({
                  id: todo.id,
                  status: assessment.suggestedResolution,
                  allowOpenItems: true,
                }));
                if (desktopApi.resolveThreadTodosBatch) {
                  const res = await desktopApi.resolveThreadTodosBatch({ items });
                  const succeeded = new Set(res.todos.map((t) => t.id));
                  if (succeeded.size > 0) {
                    setDoneIds((prev) => {
                      const next = { ...prev };
                      for (const id of succeeded) next[id] = true;
                      return next;
                    });
                  }
                  if (res.failed?.length) {
                    setStaleError(`Could not tidy ${res.failed.length} ${res.failed.length === 1 ? "card" : "cards"}: ${res.failed[0]!.error}`);
                  }
                } else {
                  const succeeded: string[] = [];
                  for (const item of items) {
                    const card = stalenessPartition.stale.find((entry) => entry.todo.id === item.id)?.todo;
                    await desktopApi.resolveThreadTodo!({
                      id: item.id,
                      status: item.status,
                      allowOpenItems: true,
                      ...(card?.federationTarget?.scope === "remote" ? { federationTarget: card.federationTarget } : {}),
                    });
                    succeeded.push(item.id);
                  }
                  setDoneIds((prev) => {
                    const next = { ...prev };
                    for (const id of succeeded) next[id] = true;
                    return next;
                  });
                }
                onTodosRefresh?.();
              } catch (cause) {
                setStaleError(formatFactoryError(cause, "Could not tidy stale to-dos."));
              } finally {
                setStaleBusy(false);
              }
            })();
          }}
          onMarkDone={(todo) => void resolveTodo(todo, "done", true)}
          onDismiss={(todo) => void resolveTodo(todo, "dismissed")}
          onKeepActive={(todo) => markKeepActive(todo.id)}
          onOpenThread={(todo) => {
            const url = threadTodoUrl(todo);
            if (url) onOpenThread(url);
          }}
        />
      ) : null}

      {fullAccessGate.fullAccessRiskDialog}
    </div>
  );
}
