import { threadTodoThreadKey } from "@pwragent/shared/contracts/thread-todos";
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import type { ThreadTodo, ThreadTodoCiApproval, ThreadTodoKind } from "@pwragent/shared/contracts/thread-todos";
import {
  THREAD_TODO_BUSY_RETRY_MS,
  THREAD_TODO_RESOLUTION_RESULTS,
  threadTodoItemProgress,
} from "@pwragent/shared/contracts/thread-todos";
import {
  partitionThreadTodosByStaleness,
  type ThreadTodoStalenessThreadContext,
} from "@pwragent/shared/thread-todo-staleness";
import { codexAsyncQuestionItemId } from "@pwragent/shared/codex-async-questions";
import { operatorTodoItemKey } from "@pwragent/shared/contracts/operator-requests";
import {
  HandoffIcon,
  MergeIcon,
  ReviewIcon,
  type IconProps,
} from "../../icons";
import { OperatorWaitRow } from "../operator-requests/OperatorWaitRow";
import { isBlockingWait, type OperatorWait } from "../operator-requests/operator-waits";
import { ThreadTodoCard, formatTodoAge, type ThreadTodoReviewSetup } from "./ThreadTodoCard";
import { threadTodoCiApprovals, threadTodoCiApprovalTitle } from "./thread-todo-ci-approval";
import type { ThreadTodoDoHereOptions, ThreadTodoResolveOptions, ThreadTodosView } from "./thread-todos-view";
import { keepBusyThreadTodos } from "./busy-thread-todos";
import {
  consumeThreadTodoReveal,
  isThreadTodoRevealPending,
  type ThreadTodoRevealRequest,
} from "./thread-todo-reveal";
import { operatorWaitMatchesFilter, threadTodoMatchesFilter, type ThreadTodoFilter } from "./thread-todo-filters";
import { tooltipHandlers, useViewportTooltip } from "../../lib/useViewportTooltip";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { useCloseOnOutsidePointer } from "./TodoFactMenu";
import { isNavigationBusy } from "../../../../shared/navigation-ipc-result";
import { StaleTodosTray } from "./StaleTodosTray";
import { useStaleTodoKeepActiveIds } from "./stale-todo-keep-active";

const EMPTY_STALENESS_MAP: ReadonlyMap<string, ThreadTodoStalenessThreadContext> = new Map();

export type ThreadTodoScope = "thread" | "project" | "all";

const SCOPES: Array<{ id: ThreadTodoScope; label: string }> = [
  { id: "thread", label: "Thread" },
  { id: "project", label: "Project" },
  { id: "all", label: "All" },
];

const KIND_ICONS: Record<ThreadTodoKind, ComponentType<IconProps> | undefined> = {
  reminder: undefined,
  review: ReviewIcon,
  merge: MergeIcon,
  handoff: HandoffIcon,
};

/** Presentation identity only: card project keys stay owner-local for mutations. */
function projectGroupKey(key: string | undefined, owner?: FederationRemoteTarget): string {
  return JSON.stringify([owner?.instanceId ?? null, key ?? null]);
}

/** Results an operator's own resolve wrote; those can be taken back. */
const RESOLUTION_RESULTS: ReadonlySet<string> = new Set(
  Object.values(THREAD_TODO_RESOLUTION_RESULTS),
);

/**
 * The lens the operator last picked. Module scope, so switching threads
 * keeps it; a reload starts again from Project.
 */
let rememberedScope: ThreadTodoScope = "project";

/**
 * Groups the operator folded, as `scope NUL group key`. Module scope like the
 * lens, so a folded project stays folded across thread switches and the rail
 * tab closing; a reload opens every group again.
 */
const rememberedCollapsed = new Set<string>();

function collapseKey(scope: ThreadTodoScope, groupKey: string): string {
  return `${scope}\0${groupKey}`;
}

/** A row in the panel: something a thread waits on, or a to-do card. */
type PanelItem =
  | { type: "wait"; key: string; wait: OperatorWait }
  | { type: "todo"; key: string; todo: ThreadTodo };

type TodoGroup = {
  key: string;
  title: string;
  /** The project's owner, in All; absent for this instance. */
  ownerInstanceId?: string;
  /** The project's directory, when a card in the group names it. */
  path?: string;
  items: PanelItem[];
  /** A wait in the group pauses a turn. */
  paused: boolean;
};

export type ThreadTodosPanelProps = {
  view: ThreadTodosView;
  /** UX may supply any combination of questions, approvals, reviews, and cards. */
  filter?: ThreadTodoFilter;
  /** `backend:threadId` of the thread on screen. */
  threadKey: string;
  threadRunning?: boolean;
  /** Directory key of that thread's project, when it has one. */
  projectKey?: string;
  /** Owner of the selected project; absent for this instance. */
  projectOwner?: FederationRemoteTarget;
  onStartReview?: (todo: ThreadTodo, options?: ThreadTodoResolveOptions) => void;
  reviewSetup?: ThreadTodoReviewSetup;
  onDoHere?: (
    todo: ThreadTodo,
    options?: ThreadTodoDoHereOptions,
  ) => void | Promise<unknown>;
  /** Answers a question in the thread on screen, through its composer. */
  onAnswerQuestion?: (text: string) => Promise<boolean>;
  /** Answers the composer took in that thread, by question item id. */
  sentQuestionAnswers?: ReadonlyMap<string, string>;
  /** A thread row's to-do chip asked to show this thread's cards. */
  revealRequest?: ThreadTodoRevealRequest;
};

/**
 * To-dos under three lenses: this thread, this project, and every thread.
 * A card for another project shows in both projects' lens. This thread's
 * open cards render whole, with their actions; every other card is a row
 * that opens its thread.
 *
 * What threads are waiting on (approvals, MCP input, questionnaires, async
 * questions) lists first in each group, most urgent first. Each lens counts
 * its open items and, in a filled pill, the ones not yet seen. Rows on screen
 * in a focused window are marked seen; the cookie stays on a row for as long
 * as the panel is open, so the operator can still tell what was new.
 */
export function ThreadTodosPanel(props: ThreadTodosPanelProps) {
  const { view, threadKey, projectKey, revealRequest } = props;
  const revealPendingForThread = isThreadTodoRevealPending(revealRequest, "rail", threadKey);
  const revealPendingForRail = isThreadTodoRevealPending(revealRequest, "rail");
  const [scope, setScopeState] = useState<ThreadTodoScope>(() =>
    revealPendingForThread ? "thread" : rememberedScope,
  );
  const [collapsed, setCollapsedState] = useState<ReadonlySet<string>>(() => {
    const next = new Set(rememberedCollapsed);
    if (revealPendingForThread) next.delete(collapseKey("thread", threadKey));
    return next;
  });
  const setCollapsed = useCallback((keys: readonly string[], fold: boolean): void => {
    for (const key of keys) {
      if (fold) rememberedCollapsed.add(key);
      else rememberedCollapsed.delete(key);
    }
    setCollapsedState(new Set(rememberedCollapsed));
  }, []);
  const [groupMenu, setGroupMenu] = useState<{ x: number; y: number }>();
  const [showResolved, setShowResolved] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const shownThreadKeyRef = useRef(threadKey);
  useLayoutEffect(() => { shownThreadKeyRef.current = threadKey; }, [threadKey]);
  const [staleBusy, setStaleBusy] = useState(false);
  const [staleError, setStaleError] = useState<string>();
  const localKeepActive = useStaleTodoKeepActiveIds();
  const effectiveKeepActiveIds = view.keepActiveIds ?? localKeepActive.keepActiveIds;
  const markKeepActive = view.keepActive ?? ((todo: ThreadTodo) => localKeepActive.markKeepActive(todo.id));
  // A Done-list owner failure, apart from card actions so neither clears
  // the other.
  const [listingError, setListingError] = useState<string>();
  const [resolved, setResolved] = useState<ThreadTodo[]>();
  // The revision whose resolved listing already spent its one busy re-list.
  const [busyRelistedRevision, setBusyRelistedRevision] = useState<number>();
  const controlId = useId();
  const coverageTooltip = useViewportTooltip({ className: "viewport-tooltip" });
  const listResolved = view.listResolved;
  const scopes = projectKey ? SCOPES : SCOPES.filter((entry) => entry.id !== "project");
  const activeScope = scope === "project" && !projectKey ? "thread" : scope;
  const setScope = (next: ThreadTodoScope): void => {
    rememberedScope = next;
    setScopeState(next);
  };
  // The chip names one thread, so its open items show under the Thread lens.
  useEffect(() => {
    if (!consumeThreadTodoReveal(revealRequest, threadKey, "rail")) return;
    rememberedScope = "thread";
    setScopeState("thread");
    setShowResolved(false);
    // The chip asked to see these items; a folded group would hide them.
    setCollapsed([collapseKey("thread", threadKey)], false);
  }, [revealRequest, threadKey, setCollapsed]);

  useEffect(() => {
    if (!showResolved || !listResolved) {
      setListingError(undefined);
      return;
    }
    let cancelled = false;
    let busyRelist: ReturnType<typeof setTimeout> | undefined;
    // A busy owner keeps the last cards and earns one re-list per change
    // event. A later change event lists again, so it needs no loop.
    const relistOnce = (): void => {
      if (busyRelistedRevision === view.revision) return;
      busyRelist = setTimeout(() => setBusyRelistedRevision(view.revision), THREAD_TODO_BUSY_RETRY_MS);
    };
    void listResolved().then((listing) => {
      if (cancelled) return;
      setResolved((current) => keepBusyThreadTodos(current, listing.todos, listing.busyThreads));
      setListingError(listing.errors?.length ? listing.errors.join("\n") : undefined);
      if (listing.busyThreads?.length) relistOnce();
    }).catch((error: unknown) => {
      if (cancelled) return;
      if (isNavigationBusy(error)) {
        relistOnce();
        return;
      }
      setListingError(String(error));
      setResolved([]);
    });
    return () => {
      cancelled = true;
      clearTimeout(busyRelist);
    };
  }, [showResolved, listResolved, view.revision, busyRelistedRevision]);

  const threadProjectForKey = view.threadProjectForKey;
  const todoInScope = (todo: ThreadTodo, lens: ThreadTodoScope): boolean => {
    switch (lens) {
      case "thread":
        return threadTodoThreadKey(todo) === threadKey;
      case "project":
        return projectKey !== undefined
          && todo.federationTarget?.instanceId === props.projectOwner?.instanceId
          && (todo.sourceProject?.key === projectKey
            || todo.targetProject?.key === projectKey);
      case "all":
        return true;
    }
  };
  const waitInScope = (wait: OperatorWait, lens: ThreadTodoScope): boolean => {
    switch (lens) {
      case "thread":
        return wait.threadKey === threadKey;
      case "project":
        return projectKey !== undefined
          && wait.federationTarget?.instanceId === props.projectOwner?.instanceId
          && threadProjectForKey(wait.threadKey)?.key === projectKey;
      case "all":
        return true;
    }
  };
  const stalenessPartition = useMemo(() => {
    if (view.staleEntries && view.staleIds) {
      const active = view.staleIds.size === 0
        ? view.open
        : view.open.filter((todo) => !view.staleIds!.has(todo.id));
      return { active, stale: view.staleEntries };
    }
    return partitionThreadTodosByStaleness(
      view.open,
      view.threadStalenessByKey ?? EMPTY_STALENESS_MAP,
      { now: Date.now(), keepActiveIds: effectiveKeepActiveIds },
    );
  }, [effectiveKeepActiveIds, view.open, view.staleEntries, view.staleIds, view.threadStalenessByKey]);

  const openItemsIn = (lens: ThreadTodoScope): PanelItem[] => [
    ...view.waits
      .filter((wait) => waitInScope(wait, lens) && operatorWaitMatchesFilter(wait, props.filter))
      .map((wait): PanelItem => ({ type: "wait", key: wait.key, wait })),
    ...stalenessPartition.active
      .filter((todo) => todoInScope(todo, lens) && threadTodoMatchesFilter(todo, props.filter))
      .map((todo): PanelItem => ({ type: "todo", key: operatorTodoItemKey(todo.id), todo })),
  ];
  const scopedStaleEntries = useMemo(
    () => stalenessPartition.stale.filter(
      ({ todo }) => todoInScope(todo, activeScope) && threadTodoMatchesFilter(todo, props.filter),
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stalenessPartition.stale, activeScope, props.filter, threadKey, projectKey, props.projectOwner?.instanceId],
  );
  const handleTidyAllStale = useCallback(async () => {
    if (scopedStaleEntries.length === 0) return;
    setStaleBusy(true);
    setStaleError(undefined);
    try {
      const batchItems = scopedStaleEntries.map(({ todo, assessment }) => ({
        id: todo.id,
        status: assessment.suggestedResolution,
        allowOpenItems: true,
      }));
      if (view.resolveBatch) {
        const result = await view.resolveBatch(batchItems);
        if (result.failed?.length) {
          setStaleError(`Could not tidy ${result.failed.length} ${result.failed.length === 1 ? "card" : "cards"}: ${result.failed[0]!.error}`);
        }
      } else {
        for (const { todo, assessment } of scopedStaleEntries) {
          await view.resolve(todo, assessment.suggestedResolution, undefined, { allowOpenItems: true });
        }
      }
    } catch (error) {
      setStaleError(error instanceof Error ? error.message : String(error));
    } finally {
      setStaleBusy(false);
    }
  }, [scopedStaleEntries, view]);
  const items: PanelItem[] | undefined = showResolved
    ? resolved
      ?.filter((todo) => todoInScope(todo, activeScope) && threadTodoMatchesFilter(todo, props.filter))
      .map((todo) => ({ type: "todo", key: operatorTodoItemKey(todo.id), todo }))
    : openItemsIn(activeScope);
  const groups = items ? groupItems(items, activeScope, props) : undefined;
  const isCollapsed = (group: TodoGroup): boolean => collapsed.has(collapseKey(activeScope, group.key));

  // Rows on screen in a focused window are seen. The panel is mounted only
  // while the rail shows it, so being rendered here is being on screen. A
  // folded group's rows are not, so they stay unread until it opens. Hold off
  // while a rail-targeted reveal is still settling onto its target thread and
  // Thread lens so off-thread items are never marked seen on an intermediate
  // Project/All or previous-thread render.
  const awaitingRevealSettle = revealPendingForRail
    && (activeScope !== "thread" || revealRequest?.threadKey !== threadKey || showResolved);
  const unseenKeys = showResolved || awaitingRevealSettle || !groups
    ? []
    : groups
      .filter((group) => !isCollapsed(group))
      .flatMap((group) => group.items)
      .filter((item) => !view.seenKeys.has(item.key))
      .map((item) => item.key);
  const unseenSignature = unseenKeys.join("\n");
  const [freshKeys, setFreshKeys] = useState<ReadonlySet<string>>(() => new Set());
  const markSeen = view.markSeen;
  useEffect(() => {
    if (!unseenSignature) return;
    const keys = unseenSignature.split("\n");
    const mark = (): void => {
      if (!document.hasFocus()) return;
      setFreshKeys((current) =>
        keys.every((key) => current.has(key)) ? current : new Set([...current, ...keys]));
      markSeen(keys);
    };
    mark();
    window.addEventListener("focus", mark);
    return () => window.removeEventListener("focus", mark);
  }, [unseenSignature, markSeen]);
  const isUnread = (key: string): boolean => !view.seenKeys.has(key) || freshKeys.has(key);

  const handleScopeKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const index = scopes.findIndex((entry) => entry.id === activeScope);
    const step = event.key === "ArrowRight" ? 1 : -1;
    const next = scopes[(index + step + scopes.length) % scopes.length]!.id;
    setScope(next);
    document.getElementById(`${controlId}-${next}`)?.focus();
  };

  const lensCounts = Object.fromEntries(SCOPES.map((entry) => {
    const lensItems = openItemsIn(entry.id);
    return [entry.id, {
      open: lensItems.length,
      unread: lensItems.filter((item) => !view.seenKeys.has(item.key)).length,
    }];
  })) as Record<ThreadTodoScope, { open: number; unread: number }>;

  const emptyText = showResolved
    ? "No resolved to-dos."
    : activeScope === "thread"
      ? "No to-dos for this thread."
      : activeScope === "project"
        ? "No to-dos for this project."
        : "Nothing to do.";
  const unavailableInstances = [...new Map(
    view.unavailableInstances?.map((instance) => [instance.instanceId, instance]),
  ).values()].sort((left, right) => left.label.localeCompare(right.label));
  const hasDisconnected = unavailableInstances.some((instance) => instance.reason === "disconnected");
  const hasUnsupported = unavailableInstances.some((instance) => instance.reason === "unsupported");
  const coverageNote = hasDisconnected && hasUnsupported
    ? "Some instances are disconnected or do not support to-dos."
    : hasDisconnected
      ? "Some instances are disconnected."
      : "Some instances do not support to-dos.";
  const coverageDetails = unavailableInstances.map((instance) =>
    `${instance.label} — ${instance.reason === "disconnected" ? "Disconnected" : "To-dos unavailable; update PwrAgent on this instance"}`,
  ).join("\n");

  const groupKeys = (groups ?? []).map((group) => collapseKey(activeScope, group.key));
  const allCollapsed = groupKeys.length > 0 && groupKeys.every((key) => collapsed.has(key));
  const noneCollapsed = groupKeys.every((key) => !collapsed.has(key));
  const toggleGroup = (event: MouseEvent<HTMLButtonElement>, group: TodoGroup): void => {
    const fold = !isCollapsed(group);
    // Option-click folds or opens every group, as a Finder disclosure does.
    setCollapsed(event.altKey ? groupKeys : [collapseKey(activeScope, group.key)], fold);
  };
  const groupMenuTrigger = useRef<HTMLElement | null>(null);
  const openGroupMenu = (event: MouseEvent<HTMLButtonElement>): void => {
    event.preventDefault();
    groupMenuTrigger.current = event.currentTarget;
    // Shift+F10 and the Menu key report no pointer: open under the header.
    const rect = event.currentTarget.getBoundingClientRect();
    const fromKeyboard = event.clientX === 0 && event.clientY === 0;
    setGroupMenu(fromKeyboard
      ? { x: rect.left, y: rect.bottom + 4 }
      : { x: event.clientX, y: event.clientY });
  };
  const closeGroupMenu = useCallback(() => setGroupMenu(undefined), []);

  // One peer can fail both the open queue and the Done list; say it once.
  const sendHere = props.onDoHere;
  const onDoHere: typeof sendHere = sendHere
    ? async (target, options) => {
        setActionError(undefined);
        const sent = await sendHere(target, options);
        // A review card says so itself.
        if (sent === false && options?.prompt === undefined && shownThreadKeyRef.current === threadKey) {
          setActionError("The message was not sent. Try again once the composer is free.");
        }
        return sent;
      }
    : undefined;
  const alertText = [...new Set([actionError, listingError, view.queueError]
    .flatMap((error) => error?.split("\n") ?? []))].join("\n");

  return (
    <section className="context-panel__section context-panel__section--todos thread-todos-panel">
      {/* The title and lens switch hold the top; only the list below scrolls. */}
      <div className="thread-todos-panel__header">
        <h3>To-dos</h3>
        {alertText ? <p className="thread-todo-card__error" role="alert">{alertText}</p> : null}
        <div className="thread-todos-panel__controls">
          <div
            aria-label="To-do scope"
            aria-orientation="horizontal"
            className="subagent-lens-switch"
            role="tablist"
            onKeyDown={handleScopeKeyDown}
          >
            {scopes.map((entry) => (
              <button
                aria-controls={`${controlId}-panel`}
                aria-label={`${entry.label}, ${lensCounts[entry.id].open} open${
                  lensCounts[entry.id].unread > 0 ? `, ${lensCounts[entry.id].unread} unread` : ""
                }`}
                aria-selected={activeScope === entry.id}
                className="subagent-lens-switch__button"
                id={`${controlId}-${entry.id}`}
                key={entry.id}
                role="tab"
                tabIndex={activeScope === entry.id ? 0 : -1}
                type="button"
                onClick={() => setScope(entry.id)}
              >
                <span>{entry.label}</span>
                {/* Filled when something is unread, plain otherwise, as on the
                    rail tab: the rail is too narrow for both counts. */}
                {lensCounts[entry.id].unread > 0 ? (
                  <span className="thread-todos-panel__unread-count">
                    {lensCounts[entry.id].unread}
                  </span>
                ) : (
                  <span className="subagent-lens-switch__count">{lensCounts[entry.id].open}</span>
                )}
              </button>
            ))}
          </div>
          <button
            type="button"
            className={`thread-todos-panel__resolved-toggle${showResolved ? " is-active" : ""}`}
            aria-pressed={showResolved}
            onClick={() => {
              setShowResolved((current) => !current);
              // Opening Done again earns its own re-list.
              setBusyRelistedRevision(undefined);
            }}
          >
            Resolved
          </button>
        </div>
      </div>
      <div className="thread-todos-panel__body">
        <div
          aria-labelledby={`${controlId}-${activeScope}`}
          id={`${controlId}-panel`}
          role="tabpanel"
        >
          {!groups ? (
            <p className="context-empty">Loading to-dos…</p>
          ) : groups.length === 0 ? (
            scopedStaleEntries.length > 0 && !showResolved ? null : <p className="context-empty">{emptyText}</p>
          ) : (
            groups.map((group, index) => {
              const folded = isCollapsed(group);
              const listId = `${controlId}-group-${index}`;
              // A folded header still says what is new in it, counted as the
              // lens tabs count: rows already seen are not new.
              const unread = folded && !showResolved
                ? group.items.filter((item) =>
                  (item.type === "wait" || item.todo.status === "open") && !view.seenKeys.has(item.key)).length
                : 0;
              const count = group.items.length;
              return (
                <section
                  key={group.key}
                  className="thread-todos-panel__group"
                  aria-label={group.title}
                >
                  <h4 className="thread-todos-panel__group-title">
                    <button
                      type="button"
                      className="thread-todos-panel__group-toggle"
                      aria-expanded={!folded}
                      aria-controls={folded ? undefined : listId}
                      aria-label={`${group.title}, ${count} ${count === 1 ? "item" : "items"}${
                        unread > 0 ? `, ${unread} unread` : ""
                      }${group.paused ? ", turn paused" : ""}`}
                      onClick={(event) => toggleGroup(event, group)}
                      onContextMenu={openGroupMenu}
                    >
                      <span className="live-work-rail__chevron" aria-hidden="true" />
                      <span className="thread-todos-panel__group-name">{group.title}</span>
                      {activeScope !== "all" && group.key === threadKey ? (
                        <span className="thread-todos-panel__thread-here">This thread</span>
                      ) : null}
                      <span className="thread-todos-panel__group-count">{count}</span>
                      {unread > 0 ? (
                        <span className="thread-todos-panel__unread-count">{unread}</span>
                      ) : null}
                      {group.paused ? (
                        <span className="thread-todos-panel__group-paused">turn paused</span>
                      ) : null}
                    </button>
                  </h4>
                  {folded ? null : (
                    <ul className="thread-todos-panel__list" id={listId}>
                      {(activeScope === "all" ? threadRuns(group.items, threadKey) : [{ key: group.key, items: group.items }]).map((run) => {
                        const rows = run.items.map((item) => {
                        if (item.type === "wait") {
                          const { wait } = item;
                          const mine = wait.threadKey === threadKey;
                          const asked = wait.question;
                          const answerOffscreen = view.answerQuestion;
                          // The thread on screen answers through its composer, which
                          // also draws the reply in its transcript. Any other local
                          // thread answers through its owner's turn FIFO.
                          const answerQuestion = !asked
                            ? undefined
                            : mine
                              ? props.onAnswerQuestion
                              : answerOffscreen
                                ? (text: string) => answerOffscreen(wait, text)
                                : undefined;
                          // Any reply closes all of a message's questions. The
                          // composer's answers include the panel's for its thread.
                          const questionSent = asked?.questions.some((_, index) => {
                            const itemId = codexAsyncQuestionItemId(asked.messageId, index);
                            return mine
                              ? props.sentQuestionAnswers?.has(itemId)
                              : view.sentQuestionAnswers?.has(`${wait.threadKey}\0${itemId}`);
                          }) ?? false;
                          return (
                            <li key={item.key}>
                              <OperatorWaitRow
                                wait={wait}
                                current={mine}
                                unread={isUnread(item.key)}
                                respond={view.respond}
                                dismissQuestion={(target) => {
                                  const question = target.question;
                                  return question ? view.dismissQuestion(question) : Promise.resolve();
                                }}
                                openWait={view.openWait}
                                answerQuestion={answerQuestion}
                                questionSent={questionSent}
                              />
                            </li>
                          );
                        }
                        const { todo } = item;
                        const mine = threadTodoThreadKey(todo) === threadKey;
                        return (
                          <li key={todo.id}>
                            {mine && todo.status === "open" ? (
                              <ThreadTodoCard
                                todo={todo}
                                copyAllTodos={threadOpenCards(group.items, threadKey)}
                                running={view.runningIds.has(todo.id)}
                                threadRunning={props.threadRunning}
                                mergeMethods={view.mergeMethods}
                                instances={view.instances}
                                localMachine={view.localMachine}
                                projectMenu={view.projectMenu}
                                onResolve={(target, status, resolution, options) => {
                                  setActionError(undefined);
                                  void view.resolve(target, status, resolution, options).catch(
                                    (error: unknown) => {
                                      setActionError(String(error));
                                    },
                                  );
                                }}
                                onRun={(target, options) => {
                                  setActionError(undefined);
                                  void view.run(target, options).catch((error: unknown) => {
                                    setActionError(String(error));
                                  });
                                }}
                                {...(view.reviewCiDeployment ? {
                                  onReviewCiDeployment: (target: ThreadTodo, approval: ThreadTodoCiApproval) => {
                                    setActionError(undefined);
                                    void view.reviewCiDeployment?.(target, approval).catch((error: unknown) => {
                                      setActionError(String(error));
                                    });
                                  },
                                } : {})}
                                onStartReview={props.onStartReview}
                                reviewSetup={props.reviewSetup}
                                onShowReview={view.openReview}
                                onDoHere={onDoHere}
                                onSetItemChecked={(target, item, checked) => {
                                  setActionError(undefined);
                                  void view.setItemChecked(target, item.id, checked).catch(
                                    (error: unknown) => {
                                      setActionError(String(error));
                                    },
                                  );
                                }}
                              />
                            ) : (
                              <TodoRow
                                todo={todo}
                                current={mine}
                                scope={activeScope}
                                projectKey={projectKey}
                                unread={todo.status === "open" && isUnread(item.key)}
                                view={view}
                              />
                            )}
                          </li>
                        );
                        });
                        if (activeScope !== "all") return <Fragment key={run.key}>{rows}</Fragment>;
                        // All groups by project; each thread in it gets a
                        // heading that holds the top under the project's.
                        const current = run.key === threadKey;
                        const first = run.items[0]!;
                        const runTitle = first.type === "wait"
                          ? view.threadTitleForKey(first.wait.threadKey)
                          : view.threadTitle(first.todo);
                        return (
                          <li key={`thread:${run.key}`} className="thread-todos-panel__thread">
                            <h5 className="thread-todos-panel__thread-title">
                              {current ? (
                                <span className="thread-todos-panel__thread-heading">
                                  <span className="thread-todos-panel__thread-name">{runTitle}</span>
                                  <span className="thread-todos-panel__thread-here">This thread</span>
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  className="thread-todos-panel__thread-heading"
                                  aria-label={`Open thread: ${runTitle}`}
                                  onClick={() => (first.type === "wait"
                                    ? view.openWait(first.wait)
                                    : view.openThread(first.todo))}
                                >
                                  <span className="thread-todos-panel__thread-name">{runTitle}</span>
                                </button>
                              )}
                            </h5>
                            <ul className="thread-todos-panel__list">{rows}</ul>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>
              );
            })
          )}
          {!showResolved && scopedStaleEntries.length > 0 ? (
            <StaleTodosTray
              entries={scopedStaleEntries}
              busy={staleBusy}
              error={staleError}
              testId="stale-todos-tray"
              getThreadTitle={(todo) => (threadTodoThreadKey(todo) === threadKey ? undefined : view.threadTitle(todo))}
              onTidyAll={() => void handleTidyAllStale()}
              onMarkDone={(todo) => {
                setStaleError(undefined);
                void view.resolve(todo, "done", undefined, { allowOpenItems: true }).catch((error: unknown) => {
                  setStaleError(error instanceof Error ? error.message : String(error));
                });
              }}
              onDismiss={(todo) => {
                setStaleError(undefined);
                void view.resolve(todo, "dismissed").catch((error: unknown) => {
                  setStaleError(error instanceof Error ? error.message : String(error));
                });
              }}
              onKeepActive={(todo) => markKeepActive(todo)}
              onOpenThread={(todo) => view.openThread(todo)}
            />
          ) : null}
        </div>
        {unavailableInstances.length > 0 ? (
          <footer className="thread-todos-panel__footnote">
            <button
              type="button"
              className="thread-todos-panel__coverage-note"
              aria-label={`${coverageNote} Show affected instances`}
              aria-describedby={coverageTooltip.visible ? coverageTooltip.tooltipId : undefined}
              {...tooltipHandlers(coverageTooltip, coverageDetails)}
              onClick={(event) => coverageTooltip.show(event.currentTarget, coverageDetails)}
            >
              {coverageNote}
            </button>
            {coverageTooltip.tooltipNode}
          </footer>
        ) : null}
      </div>
      {groupMenu ? createPortal(
        <TodoGroupMenu
          at={groupMenu}
          triggerRef={groupMenuTrigger}
          allCollapsed={allCollapsed}
          noneCollapsed={noneCollapsed}
          onClose={closeGroupMenu}
          onCollapseAll={() => setCollapsed(groupKeys, true)}
          onExpandAll={() => setCollapsed(groupKeys, false)}
        />,
        document.body,
      ) : null}
    </section>
  );
}

/** A group header's right-click menu: fold or open every group in the lens. */
function TodoGroupMenu(props: {
  at: { x: number; y: number };
  triggerRef: RefObject<HTMLElement | null>;
  allCollapsed: boolean;
  noneCollapsed: boolean;
  onClose: () => void;
  onCollapseAll: () => void;
  onExpandAll: () => void;
}) {
  const { onClose } = props;
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState(props.at);
  // Opens at the pointer, kept inside the window.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const margin = 8;
    setPosition({
      x: Math.max(margin, Math.min(props.at.x, window.innerWidth - menu.offsetWidth - margin)),
      y: Math.max(margin, Math.min(props.at.y, window.innerHeight - menu.offsetHeight - margin)),
    });
  }, [props.at]);
  useMenuNavigation({ open: true, menuRef, triggerRef: props.triggerRef, onClose });
  useCloseOnOutsidePointer({ open: true, triggerRef: props.triggerRef, menuRef, onClose });
  const choose = (run: () => void) => () => {
    onClose();
    run();
  };
  return (
    <div
      ref={menuRef}
      className="thread-context-menu"
      role="menu"
      aria-label="To-do groups"
      tabIndex={-1}
      style={{ left: position.x, top: position.y }}
    >
      <button type="button" role="menuitem" disabled={props.allCollapsed} onClick={choose(props.onCollapseAll)}>
        Collapse all groups
      </button>
      <button type="button" role="menuitem" disabled={props.noneCollapsed} onClick={choose(props.onExpandAll)}>
        Expand all groups
      </button>
    </div>
  );
}

function TodoRow(props: {
  todo: ThreadTodo;
  current: boolean;
  scope: ThreadTodoScope;
  projectKey?: string;
  unread?: boolean;
  view: ThreadTodosView;
}) {
  const { todo, view } = props;
  const title = (!todo.action ? threadTodoCiApprovalTitle(threadTodoCiApprovals(todo)) : undefined) ?? todo.title;
  const KindIcon = KIND_ICONS[todo.kind];
  const resolution = todo.status === "open"
    ? undefined
    : todo.result ?? (todo.status === "done" ? "Done" : "Dismissed");
  const route = describeRoute(todo, props.scope, props.projectKey);
  // A handoff counts only its prerequisites, and once it has started there
  // is nothing left to tick.
  const progress = todo.status !== "open" && (todo.action?.type === "start_thread" || todo.action?.type === "send_message")
    ? undefined
    : threadTodoItemProgress(todo);
  const openReview = todo.reviewId ? view.openReview : undefined;
  const main = (
    <>
      <span className="thread-todo-card__kind" aria-hidden="true">
        {KindIcon ? <KindIcon size={13} /> : <span className="thread-todo-card__ring" />}
      </span>
      <span className="thread-todos-panel__row-title">{title}</span>
      {progress ? (
        <span className="thread-todo-card__progress">
          {progress.checked} of {progress.total}
        </span>
      ) : null}
      <span className="thread-todo-card__age">
        {formatTodoAge(todo.resolvedAt ?? todo.createdAt)}
      </span>
    </>
  );
  const meta = route;
  return (
    <div
      className="thread-todos-panel__row"
      data-status={todo.status}
      data-unread={props.unread ? "true" : undefined}
    >
      {props.unread ? <span className="thread-todos-panel__unread" aria-hidden="true" /> : null}
      {props.current && !openReview ? (
        <div className="thread-todos-panel__row-main">{main}</div>
      ) : (
        <button
          type="button"
          className="thread-todos-panel__row-main"
          aria-label={`${openReview ? "Show review" : "Open thread"}: ${title}, in ${view.threadTitle(todo)}${
            progress ? `, ${progress.checked} of ${progress.total} ${progress.noun} checked` : ""
          }${props.unread ? ", unread" : ""}`}
          onClick={() => (openReview ? openReview(todo) : view.openThread(todo))}
        >
          {main}
        </button>
      )}
      {meta ? <p className="thread-todos-panel__row-route">{meta}</p> : null}
      {resolution ? (
        <p className="thread-todos-panel__row-meta">
          <span>{resolution}</span>
          {todo.startedThread ? (
            <button
              type="button"
              className="thread-todos-panel__row-link"
              onClick={() => view.openStartedThread(todo)}
            >
              Open thread
            </button>
          ) : null}
          {/* A merge or a started thread happened; only a resolve can be
              taken back, as the stack's Undo does. A handled review is
              reopened through one of its findings, in the transcript. */}
          {!todo.startedThread
            && (!todo.result || RESOLUTION_RESULTS.has(todo.result))
            && !(todo.reviewId && todo.status === "done") ? (
            <button
              type="button"
              className="thread-todos-panel__row-link"
              onClick={() => {
                void view.resolve(todo, "open").catch((error: unknown) => {
                  console.warn("Reopening a to-do failed.", error);
                });
              }}
            >
              Reopen
            </button>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Where a card came from and where it points, in the words of the lens it
 * shows in. In Project, the project is given, so only the other end is
 * named. In All, both ends are.
 */
function describeRoute(
  todo: ThreadTodo,
  scope: ThreadTodoScope,
  projectKey: string | undefined,
): string | undefined {
  const target = todo.targetProject;
  if (!target) return undefined;
  const source = todo.sourceProject;
  if (scope === "project") {
    return target.key === projectKey
      ? source ? `From ${source.label}` : undefined
      : `For ${target.label}`;
  }
  return source ? `${source.label} → ${target.label}` : `For ${target.label}`;
}

/** The thread on screen's open cards in a group: the ones drawn as cards. */
function threadOpenCards(items: PanelItem[], threadKey: string): ThreadTodo[] {
  return items.flatMap((item) => (
    item.type !== "wait"
    && item.todo.status === "open"
    && threadTodoThreadKey(item.todo) === threadKey
      ? [item.todo]
      : []
  ));
}

function groupItems(
  items: PanelItem[],
  scope: ThreadTodoScope,
  props: ThreadTodosPanelProps,
): TodoGroup[] {
  const { view } = props;
  const groups = new Map<string, TodoGroup>();
  for (const item of items) {
    // All groups by the project an item came from; the narrower lenses by
    // thread, since one project's threads are what the operator moves between.
    let key: string;
    let title: string;
    const ownerInstanceId = item.type === "wait"
      ? item.wait.federationTarget?.instanceId
      : item.todo.federationTarget?.instanceId;
    if (item.type === "wait") {
      const project = view.threadProjectForKey(item.wait.threadKey);
      key = scope === "all" ? projectGroupKey(project?.key, item.wait.federationTarget) : item.wait.threadKey;
      title = scope === "all"
        ? project?.label ?? "No project"
        : view.threadTitleForKey(item.wait.threadKey);
    } else {
      key = scope === "all"
        ? projectGroupKey(item.todo.sourceProject?.key, item.todo.federationTarget)
        : threadTodoThreadKey(item.todo);
      title = scope === "all"
        ? item.todo.sourceProject?.label ?? "No project"
        : view.threadTitle(item.todo);
    }
    // All groups by project, where one paused thread is not the group's turn.
    const paused = scope !== "all" && item.type === "wait" && isBlockingWait(item.wait);
    const group = groups.get(key);
    if (group) {
      group.items.push(item);
      group.paused ||= paused;
      group.path ??= item.type === "todo" ? item.todo.sourceProject?.path : undefined;
    } else {
      const path = item.type === "todo" ? item.todo.sourceProject?.path : undefined;
      groups.set(key, {
        key, title, ...(ownerInstanceId ? { ownerInstanceId } : {}), ...(path ? { path } : {}), items: [item], paused,
      });
    }
  }
  const first = scope === "all"
    ? props.projectKey === undefined ? undefined : projectGroupKey(props.projectKey, props.projectOwner)
    : props.threadKey;
  const ordered = [...groups.values()];
  if (scope === "all") nameMachinesOnSharedTitles(ordered, view);
  const current = ordered.findIndex((group) => group.key === first);
  if (current > 0) {
    ordered.unshift(...ordered.splice(current, 1));
  }
  return ordered;
}

/**
 * Two projects can share a label, such as one repository on this machine and
 * on a peer, or a checkout and its worktree. Their headings name the machine
 * when the machines differ, and the directory when the machine alone cannot
 * tell them apart.
 */
function nameMachinesOnSharedTitles(groups: TodoGroup[], view: ThreadTodosView): void {
  const byTitle = new Map<string, TodoGroup[]>();
  for (const group of groups) {
    const bucket = byTitle.get(group.title);
    if (bucket) bucket.push(group);
    else byTitle.set(group.title, [group]);
  }
  let instanceLabels: Map<string, string> | undefined;
  for (const shared of byTitle.values()) {
    if (shared.length < 2) continue;
    const ownerCounts = new Map<string | undefined, number>();
    for (const group of shared) {
      ownerCounts.set(group.ownerInstanceId, (ownerCounts.get(group.ownerInstanceId) ?? 0) + 1);
    }
    const hasMultipleMachines = ownerCounts.size > 1;
    if (hasMultipleMachines && !instanceLabels) {
      instanceLabels = new Map(view.instances.map((instance) => [instance.instanceId, instance.label]));
    }
    for (const group of shared) {
      const machine = hasMultipleMachines
        ? group.ownerInstanceId
          ? instanceLabels?.get(group.ownerInstanceId)
          : view.localMachine?.label
        : undefined;
      const directory = (ownerCounts.get(group.ownerInstanceId) ?? 0) > 1
        ? directoryTail(group.path)
        : undefined;
      const suffix = [machine, directory].filter(Boolean).join(" · ");
      if (suffix) group.title = `${group.title} · ${suffix}`;
    }
  }
}

/** A directory's last two segments: enough to tell a checkout from a worktree. */
function directoryTail(path: string | undefined): string | undefined {
  const segments = path?.split(/[\\/]/).filter(Boolean);
  return segments?.length ? segments.slice(-2).join("/") : undefined;
}

/**
 * A project group's items as one run per thread, in first-seen order with
 * the thread on screen first, so each thread's heading appears once.
 */
function threadRuns(items: PanelItem[], threadKey: string): Array<{ key: string; items: PanelItem[] }> {
  const runs = new Map<string, PanelItem[]>();
  for (const item of items) {
    const key = item.type === "wait" ? item.wait.threadKey : threadTodoThreadKey(item.todo);
    const run = runs.get(key);
    if (run) run.push(item);
    else runs.set(key, [item]);
  }
  const ordered = [...runs].map(([key, runItems]) => ({ key, items: runItems }));
  const current = ordered.findIndex((run) => run.key === threadKey);
  if (current > 0) ordered.unshift(...ordered.splice(current, 1));
  return ordered;
}
