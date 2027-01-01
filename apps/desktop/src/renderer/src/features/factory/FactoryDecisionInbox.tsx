import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  resolveThreadTodoMergeMethod,
  THREAD_TODO_MERGE_METHOD_LABELS,
  threadTodoBlockingItems,
  type ThreadTodo,
  type ThreadTodoMergeMethodPreferences,
} from "@pwragent/shared/contracts/thread-todos";
import { EXPLICIT_REVIEW_PULL_REQUEST_URL } from "@pwragent/shared/pull-request-review";
import type { DesktopApi } from "../../lib/desktop-api";
import { formatRelativeTime } from "../navigation/thread-time";
import { useThreadTodoFullAccessGate } from "../thread-todos/useThreadTodoFullAccessGate";
import type { FactoryRow } from "./factory-board";
import { FactoryBacklogLane } from "./FactoryBacklogLane";
import { FactoryPrChip } from "./FactoryPrChip";
import {
  buildBacklogStartRequest,
  buildHandoffStatusIndex,
  createEmptyFederatedTodoSnapshotState,
  deriveCrossHostMorningHandoffs,
  filterProjectDecisionTodos,
  handoffLiveStatus,
  partitionProjectTodos,
  reconcileFederatedTodoSnapshot,
  type BacklogStartHostOption,
  type DerivedMorningHandoff,
  type FederatedTodoSnapshotState,
} from "./factory-federation-todos";
import {
  onFactoryHandoffsChanged,
  projectRecentHandoffs,
  readFactoryHandoffs,
} from "./factory-handoffs";
import { formatFactoryError, threadTodoUrl } from "./prepare-for-merge";

export { buildHandoffStatusIndex, filterProjectDecisionTodos, handoffLiveStatus };
export type { HandoffStatusIndex } from "./factory-federation-todos";

export interface SharedFactoryTodos {
  todos: readonly ThreadTodo[] | undefined;
  mergeMethods?: ThreadTodoMergeMethodPreferences;
  loadError: string;
  disconnectedInstanceIds?: ReadonlySet<string>;
  peerLabels?: ReadonlyMap<string, string>;
  refresh: () => void;
}

const EMPTY_ROWS: readonly FactoryRow[] = [];
const EMPTY_HOST_OPTIONS: readonly BacklogStartHostOption[] = [];

function todoHostMeta(
  card: Pick<ThreadTodo, "federationTarget">,
  peerLabels?: ReadonlyMap<string, string>,
  disconnectedInstanceIds?: ReadonlySet<string>,
): { instanceId?: string; hostLabel?: string; stale: boolean } {
  const instanceId = card.federationTarget?.scope === "remote"
    ? card.federationTarget.instanceId
    : undefined;
  if (!instanceId) return { stale: false };
  return {
    instanceId,
    hostLabel: peerLabels?.get(instanceId) ?? instanceId,
    stale: Boolean(disconnectedInstanceIds?.has(instanceId)),
  };
}

function FactoryMergeLane(props: {
  cards: readonly ThreadTodo[];
  mergeMethods?: ThreadTodoMergeMethodPreferences;
  peerLabels?: ReadonlyMap<string, string>;
  disconnectedInstanceIds?: ReadonlySet<string>;
  busyId?: string;
  confirmMergeId?: string;
  selectedTodoId?: string;
  canRunAction: boolean;
  canResolve: boolean;
  onSelectTodoId?: (todoId: string) => void;
  onConfirmMergeId: (id: string | undefined) => void;
  onMerge: (card: ThreadTodo) => void;
  onDismiss: (card: ThreadTodo) => void;
  onOpenThread: (ref: string) => void;
}) {
  const {
    busyId,
    canResolve,
    canRunAction,
    cards,
    confirmMergeId,
    disconnectedInstanceIds,
    mergeMethods,
    onConfirmMergeId,
    onDismiss,
    onMerge,
    onOpenThread,
    onSelectTodoId,
    peerLabels,
    selectedTodoId,
  } = props;

  if (cards.length === 0) return null;

  return (
    <section className="factory-decision-group" aria-label="Ready for final merge">
      <div className="factory-decision-group__header">
        <h2>Ready for final merge</h2>
        <span className="factory-card-pill" data-tone="success">{cards.length}</span>
      </div>
      <ul className="factory-decision-cards">
        {cards.map((card) => {
          const threadUrl = threadTodoUrl(card);
          const pr = card.action?.type === "merge_pull_request" && EXPLICIT_REVIEW_PULL_REQUEST_URL.exec(card.action.pullRequest);
          const method = resolveThreadTodoMergeMethod(card, mergeMethods);
          const methodLabel = THREAD_TODO_MERGE_METHOD_LABELS[method];
          const blockers = threadTodoBlockingItems(card);
          const { hostLabel, stale } = todoHostMeta(card, peerLabels, disconnectedInstanceIds);
          const isBusy = busyId === card.id;
          const confirming = confirmMergeId === card.id && !stale;
          return (
            <li
              key={card.id}
              className="factory-decision-card"
              data-kind="merge"
              data-stale={stale ? "true" : undefined}
              data-selected={selectedTodoId === card.id ? "true" : undefined}
              onClick={() => onSelectTodoId?.(card.id)}
            >
              <div className="factory-decision-card__head">
                <span className="factory-card-pill" data-tone="success">Ready for merge</span>
                {hostLabel ? (
                  <span className="factory-card-pill" data-tone={stale ? "warning" : "neutral"}>
                    {stale ? `Stale · ${hostLabel} offline` : hostLabel}
                  </span>
                ) : null}
                {pr ? <FactoryPrChip url={pr[0]} number={Number(pr[4])} remote={Boolean(hostLabel)} /> : null}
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
              {stale ? (
                <p className="factory-context">
                  {hostLabel} is disconnected. Reconnect to confirm merge or dismiss on its owning host.
                </p>
              ) : null}
              {card.error ? <p className="factory-warning" role="alert">{card.error}</p> : null}
              <div className="factory-decision-card__actions">
                {canRunAction && blockers.length === 0 ? (
                  confirming ? (
                    <>
                      <button
                        type="button"
                        className="button button--primary"
                        disabled={isBusy || stale}
                        onClick={() => onMerge(card)}
                      >
                        {isBusy ? "Merging…" : `Confirm ${methodLabel.button.toLowerCase()}${pr ? ` #${pr[4]}` : ""}`}
                      </button>
                      <button
                        type="button"
                        className="button button--secondary"
                        disabled={isBusy}
                        onClick={() => onConfirmMergeId(undefined)}
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="button button--primary"
                      disabled={Boolean(busyId) || stale}
                      onClick={() => onConfirmMergeId(card.id)}
                    >
                      {methodLabel.button}{pr ? ` #${pr[4]}` : ""}
                    </button>
                  )
                ) : null}
                {threadUrl ? (
                  <button type="button" className="button button--secondary" onClick={() => onOpenThread(threadUrl)}>
                    Open thread
                  </button>
                ) : null}
                {canResolve ? (
                  <button
                    type="button"
                    className="button button--secondary"
                    disabled={Boolean(busyId) || stale}
                    onClick={() => onDismiss(card)}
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
  );
}

function FactoryDecisionsLane(props: {
  cards: readonly ThreadTodo[];
  peerLabels?: ReadonlyMap<string, string>;
  disconnectedInstanceIds?: ReadonlySet<string>;
  busyId?: string;
  selectedTodoId?: string;
  canResolve: boolean;
  onSelectTodoId?: (todoId: string) => void;
  onResolve: (card: ThreadTodo, status: "done" | "dismissed") => void;
  onOpenThread: (ref: string) => void;
}) {
  const {
    busyId,
    canResolve,
    cards,
    disconnectedInstanceIds,
    onOpenThread,
    onResolve,
    onSelectTodoId,
    peerLabels,
    selectedTodoId,
  } = props;

  if (cards.length === 0) return null;

  return (
    <section className="factory-decision-group" aria-label="Decisions and blockers">
      <div className="factory-decision-group__header">
        <h2>Decisions &amp; blockers needing you</h2>
        <span className="factory-card-pill" data-tone="warning">{cards.length}</span>
      </div>
      <ul className="factory-decision-cards">
        {cards.map((card) => {
          const threadUrl = threadTodoUrl(card);
          const kindBadge = card.kind === "review" ? "Spec / Review"
            : card.kind === "handoff" ? "Follow-up" : "Blocker / Decision";
          const blockers = threadTodoBlockingItems(card);
          const { hostLabel, stale } = todoHostMeta(card, peerLabels, disconnectedInstanceIds);
          const isBusy = busyId === card.id;
          return (
            <li
              key={card.id}
              className="factory-decision-card"
              data-kind={card.kind}
              data-stale={stale ? "true" : undefined}
              data-selected={selectedTodoId === card.id ? "true" : undefined}
              onClick={() => onSelectTodoId?.(card.id)}
            >
              <div className="factory-decision-card__head">
                <span className="factory-card-pill" data-tone={card.kind === "review" ? "info" : "warning"}>{kindBadge}</span>
                {hostLabel ? (
                  <span className="factory-card-pill" data-tone={stale ? "warning" : "neutral"}>
                    {stale ? `Stale · ${hostLabel} offline` : hostLabel}
                  </span>
                ) : null}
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
              {stale ? (
                <p className="factory-context">
                  {hostLabel} is disconnected. Reconnect to update this to-do on its owning host.
                </p>
              ) : null}
              {card.error ? <p className="factory-warning" role="alert">{card.error}</p> : null}
              <div className="factory-decision-card__actions">
                {threadUrl ? (
                  <button type="button" className="button button--primary" onClick={() => onOpenThread(threadUrl)}>
                    Open thread
                  </button>
                ) : null}
                {canResolve && blockers.length === 0 ? (
                  <button
                    type="button"
                    className="button button--secondary"
                    disabled={Boolean(busyId) || stale}
                    onClick={() => onResolve(card, "done")}
                  >
                    {isBusy ? "Saving…" : "Mark done"}
                  </button>
                ) : null}
                {canResolve ? (
                  <button
                    type="button"
                    className="button button--secondary"
                    disabled={Boolean(busyId) || stale}
                    onClick={() => onResolve(card, "dismissed")}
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
  );
}

function FactoryHandoffsSection(props: {
  handoffs: readonly DerivedMorningHandoff[];
  onOpenThread: (ref: string) => void;
}) {
  const { handoffs, onOpenThread } = props;
  if (handoffs.length === 0) return null;

  return (
    <section className="factory-decision-group" aria-label="Recent handoffs">
      <div className="factory-decision-group__header">
        <h3>Recent handoffs</h3>
        <span className="factory-context">{handoffs.length} tracked</span>
      </div>
      <ul className="factory-handoff-list">
        {handoffs.map((item) => {
          const isBrief = item.kind === "brief";
          const isPolicy = item.kind === "policy";
          const buttonLabel = isBrief
            ? `Open planning thread · ${item.title}`
            : isPolicy
              ? `Open policy thread · ${item.title}`
              : `Open thread for #${item.number}${item.title ? ` · ${item.title}` : ""}`;
          return (
            <li key={item.key} className="factory-handoff-row" data-stale={item.stale ? "true" : undefined}>
              <div className="factory-handoff-row__main">
                <span className="factory-card-pill" data-tone={item.status.tone}>{item.status.label}</span>
                {item.hostLabel ? (
                  <span className="factory-card-pill" data-tone={item.stale ? "warning" : "neutral"}>
                    {item.stale ? `Stale · ${item.hostLabel}` : item.hostLabel}
                  </span>
                ) : null}
                {isBrief ? (
                  <span className="factory-preparation-num">Brief</span>
                ) : isPolicy ? (
                  <span className="factory-preparation-num">Policy</span>
                ) : item.prUrl ? (
                  <FactoryPrChip
                    url={item.prUrl}
                    number={item.number}
                    title={item.title}
                    remote={Boolean(item.hostLabel)}
                  />
                ) : (
                  <span className="factory-preparation-num">#{item.number}</span>
                )}
                <span className="factory-handoff-row__title">{item.title}</span>
                {item.hasFeedback ? <span className="factory-context">· with feedback</span> : null}
              </div>
              <div className="factory-handoff-row__right">
                {item.timestamp !== undefined ? (
                  <time className="factory-context" dateTime={new Date(item.timestamp).toISOString()}>
                    {formatRelativeTime(item.timestamp)}
                  </time>
                ) : null}
                <button
                  type="button"
                  className="button button--secondary"
                  aria-label={buttonLabel}
                  onClick={() => onOpenThread(item.threadRef)}
                >
                  Open thread
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function FactoryDecisionInbox(props: {
  projectKey: string;
  projectRepositoryKeys?: readonly string[];
  rows?: readonly FactoryRow[];
  worktreeFolderRevision?: number;
  sharedTodos?: SharedFactoryTodos;
  desktopApi?: DesktopApi;
  list: NonNullable<DesktopApi["listThreadTodos"]>;
  runAction?: DesktopApi["runThreadTodoAction"];
  resolveTodo?: DesktopApi["resolveThreadTodo"];
  onTodosChanged?: DesktopApi["onThreadTodosChanged"];
  onCountChange?: (count: number) => void;
  onPromoteToBrief?: (card: ThreadTodo) => void;
  openThread: (ref: string) => Promise<void>;
  localInstanceId?: string;
  localMachineLabel?: string;
  startHostOptions?: readonly BacklogStartHostOption[];
  selectedTodoId?: string;
  onSelectTodoId?: (todoId: string | undefined) => void;
}) {
  const [refresh, setRefresh] = useState(0);
  const [localSnapshot, setLocalSnapshot] = useState<FederatedTodoSnapshotState>(createEmptyFederatedTodoSnapshotState);
  const [localLoaded, setLocalLoaded] = useState(false);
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
  const {
    desktopApi,
    list,
    localInstanceId,
    localMachineLabel,
    onCountChange,
    onPromoteToBrief,
    onSelectTodoId,
    onTodosChanged,
    openThread,
    projectKey,
    selectedTodoId,
    projectRepositoryKeys,
    resolveTodo,
    runAction,
    sharedTodos,
    worktreeFolderRevision = 0,
  } = props;
  const rows = props.rows ?? EMPTY_ROWS;
  const startHostOptions = props.startHostOptions ?? EMPTY_HOST_OPTIONS;
  const todos = sharedTodos ? sharedTodos.todos : (localLoaded ? localSnapshot.todos : undefined);
  const mergeMethods = sharedTodos ? sharedTodos.mergeMethods : localSnapshot.mergeMethods;
  const loadError = sharedTodos ? sharedTodos.loadError : (localLoadError || localSnapshot.loadError);
  const disconnectedInstanceIds = sharedTodos ? sharedTodos.disconnectedInstanceIds : localSnapshot.disconnectedInstanceIds;
  const peerLabels = sharedTodos ? sharedTodos.peerLabels : localSnapshot.peerLabels;

  const fullAccessGate = useThreadTodoFullAccessGate({ desktopApi });

  const triggerReload = useCallback(() => {
    if (sharedTodos) sharedTodos.refresh();
    else setRefresh((value) => value + 1);
  }, [sharedTodos]);

  const recent = useMemo(
    () => projectRecentHandoffs(handoffs, projectKey, projectRepositoryKeys),
    [handoffs, projectKey, projectRepositoryKeys],
  );
  const cards = useMemo(() => {
    void worktreeFolderRevision;
    return filterProjectDecisionTodos(todos, {
      projectKey,
      projectRepositoryKeys,
      recent,
      rows,
    });
  }, [projectKey, projectRepositoryKeys, recent, rows, todos, worktreeFolderRevision]);
  const { mergeCards, decisionCards, backlogCards } = useMemo(
    () => partitionProjectTodos(cards),
    [cards],
  );
  const handoffStatusIndex = useMemo(
    () => buildHandoffStatusIndex(cards, rows),
    [cards, rows],
  );
  const derivedHandoffs = useMemo(
    () => deriveCrossHostMorningHandoffs({
      rows,
      cards,
      optimisticHandoffs: recent,
      statusIndex: handoffStatusIndex,
      peerLabels,
      disconnectedInstanceIds,
    }),
    [cards, disconnectedInstanceIds, handoffStatusIndex, peerLabels, recent, rows],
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
    void list({ status: "open", includeConnectedPeers: true }).then((result) => {
      if (!active || requestSeqRef.current !== seq) return;
      setLocalSnapshot((prev) => reconcileFederatedTodoSnapshot(prev, { seq, response: result }));
      setLocalLoaded(true);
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
    if (todoHostMeta(card, peerLabels, disconnectedInstanceIds).stale) return;
    busyRef.current = true;
    setBusyId(card.id);
    setActionError("");
    setNotice("");
    try {
      const mergeMethod = resolveThreadTodoMergeMethod(card, mergeMethods);
      const response = await runAction({
        id: card.id,
        mergeMethod,
        ...(card.federationTarget ? { federationTarget: card.federationTarget } : {}),
      });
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
  }, [disconnectedInstanceIds, mergeMethods, peerLabels, runAction, triggerReload]);

  const handleStartBacklog = useCallback(async (card: ThreadTodo, targetHostKey: string) => {
    if (!runAction || busyRef.current) return;
    if (todoHostMeta(card, peerLabels, disconnectedInstanceIds).stale) return;
    const request = buildBacklogStartRequest({
      card,
      targetHostKey,
      localInstanceId,
    });
    await fullAccessGate.gateRun(card, {
      ...(request.startOnInstanceId ? { startOnInstanceId: request.startOnInstanceId } : {}),
      workMode: request.workMode,
    }, async () => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusyId(card.id);
      setActionError("");
      setNotice("");
      try {
        const response = await runAction(request);
        if (!mountedRef.current) return;
        if (response.todo.error || response.todo.status !== "done") {
          setActionError(formatFactoryError(response.todo.error, "Could not start backlog to-do."));
        } else {
          setNotice(response.todo.result ? `${card.title} — ${response.todo.result}` : `Started: ${card.title}`);
        }
        triggerReload();
      } catch (cause) {
        if (mountedRef.current) {
          setActionError(formatFactoryError(cause, "Could not start backlog to-do."));
        }
      } finally {
        busyRef.current = false;
        if (mountedRef.current) setBusyId(undefined);
      }
    });
  }, [disconnectedInstanceIds, fullAccessGate, localInstanceId, peerLabels, runAction, triggerReload]);

  const handleResolve = useCallback(async (card: ThreadTodo, status: "done" | "dismissed") => {
    if (!resolveTodo || busyRef.current) return;
    if (todoHostMeta(card, peerLabels, disconnectedInstanceIds).stale) return;
    busyRef.current = true;
    setBusyId(card.id);
    setActionError("");
    setNotice("");
    try {
      await resolveTodo({
        id: card.id,
        status,
        ...(card.federationTarget ? { federationTarget: card.federationTarget } : {}),
      });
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
  }, [disconnectedInstanceIds, peerLabels, resolveTodo, triggerReload]);

  const openCardThread = useCallback((ref: string) => {
    setActionError("");
    void openThread(ref).catch((cause: unknown) => {
      if (mountedRef.current) {
        setActionError(formatFactoryError(cause, "Could not open thread."));
      }
    });
  }, [openThread]);

  const bannerError = actionError || loadError;
  const summaryText = cards === undefined
    ? "Reading open decisions, merge-ready pull requests, and project backlog…"
    : cards.length === 0
      ? "No open decisions, blockers, or backlog to-dos for this project."
      : [
          `${mergeCards.length} ready for final merge`,
          `${decisionCards.length} ${decisionCards.length === 1 ? "decision or blocker" : "decisions & blockers"} needing you`,
          ...(backlogCards.length > 0 ? [`${backlogCards.length} in project backlog`] : []),
        ].join(" · ") + ".";

  return (
    <section className="factory-preparation factory-decisions" aria-label="Project to-dos">
      <div className="factory-decisions-toolbar">
        <p className="factory-preparation-intro">{summaryText}</p>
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

      <FactoryMergeLane
        cards={mergeCards}
        mergeMethods={mergeMethods}
        peerLabels={peerLabels}
        disconnectedInstanceIds={disconnectedInstanceIds}
        busyId={busyId}
        confirmMergeId={confirmMergeId}
        selectedTodoId={selectedTodoId}
        canRunAction={Boolean(runAction)}
        canResolve={Boolean(resolveTodo)}
        onSelectTodoId={onSelectTodoId}
        onConfirmMergeId={setConfirmMergeId}
        onMerge={(card) => void handleMerge(card)}
        onDismiss={(card) => void handleResolve(card, "dismissed")}
        onOpenThread={openCardThread}
      />

      <FactoryDecisionsLane
        cards={decisionCards}
        peerLabels={peerLabels}
        disconnectedInstanceIds={disconnectedInstanceIds}
        busyId={busyId}
        selectedTodoId={selectedTodoId}
        canResolve={Boolean(resolveTodo)}
        onSelectTodoId={onSelectTodoId}
        onResolve={(card, status) => void handleResolve(card, status)}
        onOpenThread={openCardThread}
      />

      <FactoryBacklogLane
        cards={backlogCards}
        peerLabels={peerLabels}
        disconnectedInstanceIds={disconnectedInstanceIds}
        startHostOptions={startHostOptions}
        localInstanceId={localInstanceId}
        localMachineLabel={localMachineLabel}
        busyId={busyId}
        canStart={Boolean(runAction)}
        canDismiss={Boolean(resolveTodo)}
        onStartNow={(card, hostKey) => void handleStartBacklog(card, hostKey)}
        onPromoteToBrief={onPromoteToBrief}
        onDismiss={(card) => void handleResolve(card, "dismissed")}
        onOpenThread={openCardThread}
      />

      {cards && cards.length === 0 && !bannerError ? (
        <div className="factory-decisions-empty" role="status">
          <strong>All clear in Project to-dos</strong>
          <p className="factory-context">
            When prepared PRs finish review, checks, and risk assessment — or hit a blocker or deferred follow-up needing your call — their cards appear here across connected peers.
          </p>
        </div>
      ) : null}

      <FactoryHandoffsSection
        handoffs={derivedHandoffs}
        onOpenThread={openCardThread}
      />

      {fullAccessGate.fullAccessRiskDialog}
    </section>
  );
}
