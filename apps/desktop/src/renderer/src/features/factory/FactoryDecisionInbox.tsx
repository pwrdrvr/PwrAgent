import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import {
  resolveThreadTodoMergeMethod,
  THREAD_TODO_MERGE_METHOD_LABELS,
  threadTodoBlockingItems,
  type ThreadTodo,
  type ThreadTodoMergeMethodPreferences,
} from "@pwragent/shared/contracts/thread-todos";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";
import { EXPLICIT_REVIEW_PULL_REQUEST_URL } from "@pwragent/shared/pull-request-review";
import { isToolManagedWorktreePath } from "@pwragent/shared/worktree-paths";
import type { DesktopApi } from "../../lib/desktop-api";
import { openExternalUrl } from "../../lib/open-external-url";
import { formatRelativeTime } from "../navigation/thread-time";
import type { FactoryRow } from "./factory-board";
import {
  onFactoryHandoffsChanged,
  projectRecentHandoffs,
  readFactoryHandoffs,
  sameFactoryProjectKey,
  type FactoryHandoff,
} from "./factory-handoffs";
import { formatFactoryError } from "./prepare-for-merge";

function prUrlKey(url: string | undefined): string {
  if (!url) return "";
  return normalizeFactoryPrUrl(url) ?? url.toLowerCase();
}

export function filterProjectDecisionTodos(
  todos: readonly ThreadTodo[] | undefined,
  projectKey: string,
  recent: readonly FactoryHandoff[],
): ThreadTodo[] | undefined {
  if (!todos) return undefined;
  const scoped = projectRecentHandoffs(recent, projectKey);
  const threads = new Set<string>();
  const openPrThreads = new Set<string>();
  const prs = new Set<string>();
  for (const item of scoped) {
    threads.add(item.threadRef);
    if (item.kind === "policy" || item.kind === "brief") openPrThreads.add(item.threadRef);
    const key = prUrlKey(item.prUrl);
    if (key) prs.add(key);
  }
  return todos.filter((card) => {
    if (card.federationTarget) return false;
    if (card.targetProject) return sameFactoryProjectKey(card.targetProject.key, projectKey);
    if (sameFactoryProjectKey(card.sourceProject?.key, projectKey)) return true;
    // A new worktree can file its card under its own checkout. Recover the project
    // from this operator's accepted handoff while respecting explicit destinations.
    const cardThread = buildThreadUrl(card);
    if (!threads.has(cardThread)) return false;
    const isManagedWorktree = !card.sourceProject || isToolManagedWorktreePath(card.sourceProject.path);
    if (card.action?.type === "merge_pull_request") {
      return prs.has(prUrlKey(card.action.pullRequest)) || (isManagedWorktree && openPrThreads.has(cardThread));
    }
    return isManagedWorktree;
  });
}

export interface HandoffStatusIndex {
  mergeThreads: ReadonlySet<string>;
  decisionThreads: ReadonlySet<string>;
  mergePrUrls: ReadonlySet<string>;
  rowsByPrUrl: ReadonlyMap<string, FactoryRow>;
}

/**
 * Pre-indexes open decision cards and board rows in O(T + R) so resolving live
 * status for H handoffs runs in O(H + T + R) instead of O(H × (T + R)).
 */
export function buildHandoffStatusIndex(
  cards: readonly ThreadTodo[] | undefined,
  rows: readonly FactoryRow[],
): HandoffStatusIndex {
  const mergeThreads = new Set<string>();
  const decisionThreads = new Set<string>();
  const mergePrUrls = new Set<string>();
  if (cards) {
    for (const card of cards) {
      const ref = buildThreadUrl(card);
      if (card.action?.type === "merge_pull_request") {
        mergeThreads.add(ref);
        const key = prUrlKey(card.action.pullRequest);
        if (key) mergePrUrls.add(key);
      } else {
        decisionThreads.add(ref);
      }
    }
  }
  const rowsByPrUrl = new Map<string, FactoryRow>();
  for (const row of rows) {
    const key = prUrlKey(row.pr?.url);
    if (key && !rowsByPrUrl.has(key)) rowsByPrUrl.set(key, row);
  }
  return { mergeThreads, decisionThreads, mergePrUrls, rowsByPrUrl };
}

export function handoffLiveStatus(
  item: FactoryHandoff,
  index: HandoffStatusIndex,
): { label: string; tone: "success" | "warning" | "accent" | "info" | "neutral" } {
  const prKey = prUrlKey(item.prUrl);
  if (prKey ? index.mergePrUrls.has(prKey) : index.mergeThreads.has(item.threadRef)) {
    return { label: "Ready for merge", tone: "success" };
  }
  if (index.decisionThreads.has(item.threadRef)) {
    return { label: item.kind === "brief" ? "Spec ready to review" : "Needs decision", tone: "warning" };
  }
  if (prKey) {
    const row = index.rowsByPrUrl.get(prKey);
    if (row?.pr?.lifecycle === "merged") return { label: "Merged", tone: "success" };
    if (row?.pr?.localState?.agentRunning || row?.linkedThread?.running || row?.run?.status === "active") {
      return { label: "Agent running", tone: "accent" };
    }
  }
  switch (item.delivery) {
    case "attention": return { label: "Needs attention", tone: "warning" };
    case "new_worktree": return { label: "Started in worktree", tone: "info" };
    case "queued": return { label: "Queued in thread", tone: "info" };
    case "started": return { label: "Started in thread", tone: "info" };
    default: return { label: "Sent to thread", tone: "neutral" };
  }
}

export interface SharedFactoryTodos {
  todos: readonly ThreadTodo[] | undefined;
  mergeMethods?: ThreadTodoMergeMethodPreferences;
  loadError: string;
  refresh: () => void;
}

const EMPTY_ROWS: readonly FactoryRow[] = [];

export function FactoryDecisionInbox(props: {
  projectKey: string;
  rows?: readonly FactoryRow[];
  worktreeFolderRevision?: number;
  sharedTodos?: SharedFactoryTodos;
  list: NonNullable<DesktopApi["listThreadTodos"]>;
  runAction?: DesktopApi["runThreadTodoAction"];
  resolveTodo?: DesktopApi["resolveThreadTodo"];
  onTodosChanged?: DesktopApi["onThreadTodosChanged"];
  onCountChange?: (count: number) => void;
  openThread: (ref: string) => Promise<void>;
}) {
  const [refresh, setRefresh] = useState(0);
  const [localTodos, setLocalTodos] = useState<ThreadTodo[]>();
  const [localMergeMethods, setLocalMergeMethods] = useState<ThreadTodoMergeMethodPreferences>();
  const [localLoadError, setLocalLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [busyId, setBusyId] = useState<string>();
  const [confirmMergeId, setConfirmMergeId] = useState<string>();
  const [handoffs, setHandoffs] = useState(readFactoryHandoffs);
  const requestSeqRef = useRef(0);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);
  const { list, onCountChange, onTodosChanged, openThread, projectKey, resolveTodo, runAction, sharedTodos, worktreeFolderRevision = 0 } = props;
  const rows = props.rows ?? EMPTY_ROWS;
  const todos = sharedTodos ? sharedTodos.todos : localTodos;
  const mergeMethods = sharedTodos ? sharedTodos.mergeMethods : localMergeMethods;
  const loadError = sharedTodos ? sharedTodos.loadError : localLoadError;

  const triggerReload = useCallback(() => {
    if (sharedTodos) sharedTodos.refresh();
    else setRefresh((value) => value + 1);
  }, [sharedTodos]);

  const recent = useMemo(
    () => projectRecentHandoffs(handoffs, projectKey),
    [handoffs, projectKey],
  );
  const cards = useMemo(() => {
    void worktreeFolderRevision;
    return filterProjectDecisionTodos(todos, projectKey, recent);
  }, [projectKey, recent, todos, worktreeFolderRevision]);
  const mergeCards = useMemo(
    () => (cards ?? []).filter((card) => card.action?.type === "merge_pull_request"),
    [cards],
  );
  const decisionCards = useMemo(
    () => (cards ?? []).filter((card) => card.action?.type !== "merge_pull_request"),
    [cards],
  );
  const handoffStatusIndex = useMemo(
    () => buildHandoffStatusIndex(cards, rows),
    [cards, rows],
  );

  useEffect(() => {
    if (cards && onCountChange) onCountChange(cards.length);
  }, [cards, onCountChange]);

  useEffect(() => onFactoryHandoffsChanged(() => setHandoffs(readFactoryHandoffs())), []);

  useEffect(() => {
    if (sharedTodos || !onTodosChanged) return undefined;
    return onTodosChanged(() => setRefresh((value) => value + 1));
  }, [onTodosChanged, sharedTodos]);

  useEffect(() => {
    if (sharedTodos) return undefined;
    let active = true;
    const seq = ++requestSeqRef.current;
    setLocalLoadError("");
    void list({ status: "open" }).then((result) => {
      if (!active || requestSeqRef.current !== seq) return;
      setLocalTodos(result.todos);
      setLocalMergeMethods(result.mergeMethods);
      setLocalLoadError(result.errors?.join(" · ") ?? "");
    }, (cause: unknown) => {
      if (active && requestSeqRef.current === seq) {
        setLocalLoadError(formatFactoryError(cause, "Could not load project to-dos."));
      }
    });
    const reload = () => setRefresh((value) => value + 1);
    window.addEventListener("focus", reload);
    return () => {
      active = false;
      window.removeEventListener("focus", reload);
    };
  }, [list, projectKey, refresh, sharedTodos]);

  const handleMerge = useCallback(async (card: ThreadTodo) => {
    if (!runAction || busyRef.current) return;
    busyRef.current = true;
    setBusyId(card.id);
    setActionError("");
    setNotice("");
    try {
      const mergeMethod = resolveThreadTodoMergeMethod(card, mergeMethods);
      const response = await runAction({ id: card.id, mergeMethod });
      if (!mountedRef.current) return;
      setConfirmMergeId(undefined);
      if (response.todo.error || response.todo.status !== "done") {
        setActionError(formatFactoryError(response.todo.error, "Could not merge pull request."));
      } else {
        setNotice(response.todo.result ? `${card.title} — ${response.todo.result}` : `Merged: ${card.title}`);
      }
      triggerReload();
    } catch (cause) {
      if (mountedRef.current) {
        setActionError(formatFactoryError(cause, "Could not merge pull request."));
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusyId(undefined);
    }
  }, [mergeMethods, runAction, triggerReload]);

  const handleResolve = useCallback(async (card: ThreadTodo, status: "done" | "dismissed") => {
    if (!resolveTodo || busyRef.current) return;
    busyRef.current = true;
    setBusyId(card.id);
    setActionError("");
    setNotice("");
    try {
      await resolveTodo({ id: card.id, status });
      if (!mountedRef.current) return;
      setConfirmMergeId(undefined);
      setNotice(status === "done" ? `Marked done: ${card.title}` : `Dismissed: ${card.title}`);
      triggerReload();
    } catch (cause) {
      if (mountedRef.current) {
        setActionError(formatFactoryError(cause, "Could not update to-do."));
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusyId(undefined);
    }
  }, [resolveTodo, triggerReload]);

  const openCardThread = useCallback((ref: string) => {
    setActionError("");
    void openThread(ref).catch((cause: unknown) => {
      if (mountedRef.current) {
        setActionError(formatFactoryError(cause, "Could not open thread."));
      }
    });
  }, [openThread]);

  const bannerError = actionError || loadError;

  return (
    <section className="factory-preparation factory-decisions" aria-label="Project to-dos">
      <div className="factory-decisions-toolbar">
        <p className="factory-preparation-intro">
          {cards === undefined
            ? "Reading open decisions and merge-ready pull requests…"
            : cards.length === 0
              ? "No open decisions or blockers for this project."
              : `${mergeCards.length} ready for final merge · ${decisionCards.length} ${decisionCards.length === 1 ? "decision or blocker" : "decisions & blockers"} needing you.`}
        </p>
        <button
          type="button"
          className="button button--secondary"
          onClick={() => {
            setActionError("");
            triggerReload();
          }}
        >
          Refresh to-dos
        </button>
      </div>

      {bannerError ? <p role="alert" className="factory-warning">{bannerError}</p> : null}
      {notice ? <p role="status" className="factory-preparation-summary" data-tone="success">{notice}</p> : null}

      {mergeCards.length > 0 ? (
        <section className="factory-decision-group" aria-label="Ready for final merge">
          <div className="factory-decision-group__header">
            <h2>Ready for final merge</h2>
            <span className="factory-card-pill" data-tone="success">{mergeCards.length}</span>
          </div>
          <ul className="factory-decision-cards">
            {mergeCards.map((card) => {
              const pr = card.action?.type === "merge_pull_request" && EXPLICIT_REVIEW_PULL_REQUEST_URL.exec(card.action.pullRequest);
              const method = resolveThreadTodoMergeMethod(card, mergeMethods);
              const methodLabel = THREAD_TODO_MERGE_METHOD_LABELS[method];
              const blockers = threadTodoBlockingItems(card);
              const isBusy = busyId === card.id;
              const confirming = confirmMergeId === card.id;
              return (
                <li key={card.id} className="factory-decision-card" data-kind="merge">
                  <div className="factory-decision-card__head">
                    <span className="factory-card-pill" data-tone="success">Ready for merge</span>
                    {pr ? <span className="factory-preparation-num">#{pr[4]}</span> : null}
                    <strong className="factory-decision-card__title">{card.title}</strong>
                    {card.updatedAt ? (
                      <time className="factory-context" dateTime={new Date(card.updatedAt).toISOString()}>
                        {formatRelativeTime(card.updatedAt)}
                      </time>
                    ) : null}
                  </div>
                  {card.detail ? <p className="factory-decision-card__detail">{card.detail}</p> : null}
                  {blockers.length > 0 ? (
                    <p className="factory-warning">
                      {blockers.length} open {blockers.length === 1 ? "prerequisite" : "prerequisites"} — inspect in thread before merging.
                    </p>
                  ) : null}
                  {card.error ? <p className="factory-warning" role="alert">{card.error}</p> : null}
                  <div className="factory-decision-card__actions">
                    {props.runAction && blockers.length === 0 ? (
                      confirming ? (
                        <>
                          <button
                            type="button"
                            className="button button--primary"
                            disabled={isBusy}
                            onClick={() => void handleMerge(card)}
                          >
                            {isBusy ? "Merging…" : `Confirm ${methodLabel.button.toLowerCase()}${pr ? ` #${pr[4]}` : ""}`}
                          </button>
                          <button
                            type="button"
                            className="button button--secondary"
                            disabled={isBusy}
                            onClick={() => setConfirmMergeId(undefined)}
                          >
                            Cancel
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="button button--primary"
                          disabled={Boolean(busyId)}
                          onClick={() => setConfirmMergeId(card.id)}
                        >
                          {methodLabel.button}{pr ? ` #${pr[4]}` : ""}
                        </button>
                      )
                    ) : null}
                    {pr ? (
                      <button type="button" className="button button--secondary" onClick={() => openExternalUrl(pr[0])}>
                        View PR #{pr[4]} on GitHub
                      </button>
                    ) : null}
                    <button type="button" className="button button--secondary" onClick={() => openCardThread(buildThreadUrl(card))}>
                      Open thread
                    </button>
                    {props.resolveTodo ? (
                      <button
                        type="button"
                        className="button button--secondary"
                        disabled={Boolean(busyId)}
                        onClick={() => void handleResolve(card, "dismissed")}
                      >
                        Dismiss
                      </button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {decisionCards.length > 0 ? (
        <section className="factory-decision-group" aria-label="Decisions and blockers">
          <div className="factory-decision-group__header">
            <h2>Decisions &amp; blockers needing you</h2>
            <span className="factory-card-pill" data-tone="warning">{decisionCards.length}</span>
          </div>
          <ul className="factory-decision-cards">
            {decisionCards.map((card) => {
              const kindBadge = card.kind === "review" ? "Spec / Review"
                : card.kind === "handoff" ? "Follow-up" : "Blocker / Decision";
              const blockers = threadTodoBlockingItems(card);
              const isBusy = busyId === card.id;
              return (
                <li key={card.id} className="factory-decision-card" data-kind={card.kind}>
                  <div className="factory-decision-card__head">
                    <span className="factory-card-pill" data-tone={card.kind === "review" ? "info" : "warning"}>{kindBadge}</span>
                    <strong className="factory-decision-card__title">{card.title}</strong>
                    {card.updatedAt ? (
                      <time className="factory-context" dateTime={new Date(card.updatedAt).toISOString()}>
                        {formatRelativeTime(card.updatedAt)}
                      </time>
                    ) : null}
                  </div>
                  {card.detail ? <p className="factory-decision-card__detail">{card.detail}</p> : null}
                  {blockers.length > 0 ? (
                    <ul className="factory-decision-card__steps">
                      {blockers.slice(0, 3).map((item) => <li key={item.id}>{item.text}</li>)}
                    </ul>
                  ) : null}
                  {card.error ? <p className="factory-warning" role="alert">{card.error}</p> : null}
                  <div className="factory-decision-card__actions">
                    <button type="button" className="button button--primary" onClick={() => openCardThread(buildThreadUrl(card))}>
                      Open thread
                    </button>
                    {props.resolveTodo && blockers.length === 0 ? (
                      <button
                        type="button"
                        className="button button--secondary"
                        disabled={Boolean(busyId)}
                        onClick={() => void handleResolve(card, "done")}
                      >
                        {isBusy ? "Saving…" : "Mark done"}
                      </button>
                    ) : null}
                    {props.resolveTodo ? (
                      <button
                        type="button"
                        className="button button--secondary"
                        disabled={Boolean(busyId)}
                        onClick={() => void handleResolve(card, "dismissed")}
                      >
                        Dismiss
                      </button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {cards && cards.length === 0 && !bannerError ? (
        <div className="factory-decisions-empty" role="status">
          <strong>All clear in Project to-dos</strong>
          <p className="factory-context">
            When prepared PRs finish review, checks, and risk assessment — or hit a blocker needing your call — their decision cards appear here.
          </p>
        </div>
      ) : null}

      {recent.length ? (
        <section className="factory-decision-group" aria-label="Recent handoffs">
          <div className="factory-decision-group__header">
            <h3>Recent handoffs</h3>
            <span className="factory-context">{recent.length} tracked</span>
          </div>
          <ul className="factory-handoff-list">
            {recent.map((item) => {
              const live = handoffLiveStatus(item, handoffStatusIndex);
              const isBrief = item.kind === "brief";
              const isPolicy = item.kind === "policy";
              const rowKey = isBrief || isPolicy ? `${item.kind}:${item.threadRef}` : `pr:${prUrlKey(item.prUrl)}`;
              const buttonLabel = isBrief
                ? `Open planning thread · ${item.title}`
                : isPolicy
                  ? `Open policy thread · ${item.title}`
                  : `Open thread for #${item.number}${item.title ? ` · ${item.title}` : ""}`;
              return (
                <li key={rowKey} className="factory-handoff-row">
                  <div className="factory-handoff-row__main">
                    <span className="factory-card-pill" data-tone={live.tone}>{live.label}</span>
                    {isBrief ? (
                      <span className="factory-preparation-num">Brief</span>
                    ) : isPolicy ? (
                      <span className="factory-preparation-num">Policy</span>
                    ) : (
                      <span className="factory-preparation-num">#{item.number}</span>
                    )}
                    <span className="factory-handoff-row__title">
                      {item.title || (isBrief ? "Project specification" : isPolicy ? "Enable Factory semi-auto policy" : `PR #${item.number}`)}
                    </span>
                    {item.hasFeedback ? <span className="factory-context">· with feedback</span> : null}
                  </div>
                  <div className="factory-handoff-row__right">
                    <time className="factory-context" dateTime={new Date(item.acceptedAt).toISOString()}>
                      {formatRelativeTime(item.acceptedAt)}
                    </time>
                    <button
                      type="button"
                      className="button button--secondary"
                      aria-label={buttonLabel}
                      onClick={() => openCardThread(item.threadRef)}
                    >
                      Open thread
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </section>
  );
}
