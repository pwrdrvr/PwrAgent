import { useCallback, useEffect, useMemo, useState } from "react";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import {
  resolveThreadTodoMergeMethod,
  THREAD_TODO_MERGE_METHOD_LABELS,
  threadTodoBlockingItems,
  type ThreadTodo,
  type ThreadTodoMergeMethodPreferences,
} from "@pwragent/shared/contracts/thread-todos";
import { EXPLICIT_REVIEW_PULL_REQUEST_URL } from "@pwragent/shared/pull-request-review";
import { isToolManagedWorktreePath } from "@pwragent/shared/worktree-paths";
import type { DesktopApi } from "../../lib/desktop-api";
import { openExternalUrl } from "../../lib/open-external-url";
import { formatRelativeTime } from "../navigation/thread-time";
import type { FactoryRow } from "./factory-board";
import {
  onFactoryHandoffsChanged,
  readFactoryHandoffs,
  sameFactoryProjectKey,
  type FactoryHandoff,
} from "./factory-handoffs";
import { formatFactoryError } from "./prepare-for-merge";

export function filterProjectDecisionTodos(
  todos: readonly ThreadTodo[] | undefined,
  projectKey: string,
  recent: readonly FactoryHandoff[],
): ThreadTodo[] | undefined {
  if (!todos) return undefined;
  const threads = new Set(recent.map((item) => item.threadRef));
  const prs = new Set(recent.filter((item) => item.prUrl).map((item) => item.prUrl.toLowerCase()));
  return todos.filter((card) => {
    if (card.federationTarget) return false;
    if (card.targetProject) return sameFactoryProjectKey(card.targetProject.key, projectKey);
    if (sameFactoryProjectKey(card.sourceProject?.key, projectKey)) return true;
    // A new worktree can file its card under its own checkout. Recover the project
    // from this operator's accepted handoff while respecting explicit destinations.
    if (!threads.has(buildThreadUrl(card))) return false;
    if (card.action?.type === "merge_pull_request") return prs.has(card.action.pullRequest.toLowerCase());
    return !card.sourceProject || isToolManagedWorktreePath(card.sourceProject.path);
  });
}

function handoffLiveStatus(
  item: FactoryHandoff,
  cards: readonly ThreadTodo[] | undefined,
  rows: readonly FactoryRow[],
): { label: string; tone: "success" | "warning" | "accent" | "info" | "neutral" } {
  const prUrlLower = item.prUrl.toLowerCase();
  const matchingCards = (cards ?? []).filter((card) => {
    if (buildThreadUrl(card) === item.threadRef) return true;
    if (prUrlLower && card.action?.type === "merge_pull_request" && card.action.pullRequest.toLowerCase() === prUrlLower) {
      return true;
    }
    return false;
  });
  if (matchingCards.some((card) => card.action?.type === "merge_pull_request")) {
    return { label: "Ready for merge", tone: "success" };
  }
  if (matchingCards.length > 0) {
    return { label: item.kind === "brief" ? "Spec ready to review" : "Needs decision", tone: "warning" };
  }
  if (prUrlLower) {
    const row = rows.find((candidate) => candidate.pr?.url.toLowerCase() === prUrlLower);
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

export function FactoryDecisionInbox(props: {
  projectKey: string;
  rows?: readonly FactoryRow[];
  worktreeFolderRevision?: number;
  list: NonNullable<DesktopApi["listThreadTodos"]>;
  runAction?: DesktopApi["runThreadTodoAction"];
  resolveTodo?: DesktopApi["resolveThreadTodo"];
  onTodosChanged?: DesktopApi["onThreadTodosChanged"];
  onCountChange?: (count: number) => void;
  openThread: (ref: string) => Promise<void>;
}) {
  const [refresh, setRefresh] = useState(0);
  const [todos, setTodos] = useState<ThreadTodo[]>();
  const [mergeMethods, setMergeMethods] = useState<ThreadTodoMergeMethodPreferences>();
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [busyId, setBusyId] = useState<string>();
  const [confirmMergeId, setConfirmMergeId] = useState<string>();
  const [handoffs, setHandoffs] = useState(readFactoryHandoffs);
  const { list, onCountChange, onTodosChanged, projectKey, worktreeFolderRevision = 0 } = props;
  const rows = props.rows ?? [];

  const recent = useMemo(() => {
    const seen = new Set<string>();
    const filtered: FactoryHandoff[] = [];
    for (const item of handoffs) {
      if (!sameFactoryProjectKey(item.projectKey, projectKey)) continue;
      const dedupeKey = item.kind === "brief" ? `brief:${item.threadRef}` : `pr:${item.prUrl.toLowerCase()}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      filtered.push(item);
    }
    return filtered;
  }, [handoffs, projectKey]);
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

  useEffect(() => {
    if (cards && onCountChange) onCountChange(cards.length);
  }, [cards, onCountChange]);

  useEffect(() => onFactoryHandoffsChanged(() => setHandoffs(readFactoryHandoffs())), []);

  useEffect(() => {
    if (!onTodosChanged) return undefined;
    return onTodosChanged(() => setRefresh((value) => value + 1));
  }, [onTodosChanged]);

  useEffect(() => {
    let active = true;
    setLoadError("");
    void list({ status: "open" }).then((result) => {
      if (!active) return;
      setTodos(result.todos);
      setMergeMethods(result.mergeMethods);
      setLoadError(result.errors?.join(" · ") ?? "");
    }, (cause: unknown) => {
      if (active) setLoadError(formatFactoryError(cause, "Could not load project to-dos."));
    });
    const reload = () => setRefresh((value) => value + 1);
    window.addEventListener("focus", reload);
    return () => {
      active = false;
      window.removeEventListener("focus", reload);
    };
  }, [list, projectKey, refresh]);

  const handleMerge = useCallback(async (card: ThreadTodo) => {
    if (!props.runAction) return;
    setBusyId(card.id);
    setActionError("");
    setNotice("");
    try {
      const mergeMethod = resolveThreadTodoMergeMethod(card, mergeMethods);
      const response = await props.runAction({ id: card.id, mergeMethod });
      setConfirmMergeId(undefined);
      if (response.todo.error || response.todo.status !== "done") {
        setActionError(formatFactoryError(response.todo.error, "Could not merge pull request."));
      } else {
        setNotice(response.todo.result ? `${card.title} — ${response.todo.result}` : `Merged: ${card.title}`);
      }
      setRefresh((value) => value + 1);
    } catch (cause) {
      setActionError(formatFactoryError(cause, "Could not merge pull request."));
    } finally {
      setBusyId(undefined);
    }
  }, [mergeMethods, props]);

  const handleResolve = useCallback(async (card: ThreadTodo, status: "done" | "dismissed") => {
    if (!props.resolveTodo) return;
    setBusyId(card.id);
    setActionError("");
    setNotice("");
    try {
      await props.resolveTodo({ id: card.id, status });
      setConfirmMergeId(undefined);
      setNotice(status === "done" ? `Marked done: ${card.title}` : `Dismissed: ${card.title}`);
      setRefresh((value) => value + 1);
    } catch (cause) {
      setActionError(formatFactoryError(cause, "Could not update to-do."));
    } finally {
      setBusyId(undefined);
    }
  }, [props]);

  const openCardThread = useCallback((ref: string) => {
    setActionError("");
    void props.openThread(ref).catch((cause: unknown) =>
      setActionError(formatFactoryError(cause, "Could not open thread.")));
  }, [props]);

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
            setRefresh((value) => value + 1);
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
              const live = handoffLiveStatus(item, cards, rows);
              const isBrief = item.kind === "brief";
              const buttonLabel = isBrief
                ? `Open planning thread · ${item.title}`
                : `Open thread for #${item.number}${item.title ? ` · ${item.title}` : ""}`;
              return (
                <li key={isBrief ? `brief:${item.threadRef}` : `pr:${item.prUrl.toLowerCase()}`} className="factory-handoff-row">
                  <div className="factory-handoff-row__main">
                    <span className="factory-card-pill" data-tone={live.tone}>{live.label}</span>
                    {isBrief ? (
                      <span className="factory-preparation-num">Brief</span>
                    ) : (
                      <span className="factory-preparation-num">#{item.number}</span>
                    )}
                    <span className="factory-handoff-row__title">{item.title || (isBrief ? "Project specification" : `PR #${item.number}`)}</span>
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
