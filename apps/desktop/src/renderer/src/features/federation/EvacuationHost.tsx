import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { CloseIcon, ExpandIcon } from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";
import { isFederationViewerWindow } from "../../lib/federation-window";
import { flyBetween } from "../../lib/fly-between";
import { isEditableTarget } from "../../lib/keyboard-accel";
import { keydownMatchesAction } from "../../lib/keybindings-store";
import type { ProjectIdentity } from "../../lib/federation-project-match";
import type { ResolvedThreadLink } from "../../lib/thread-links";
import type { ThreadQueuedMessageState } from "../../lib/useThreadQueuedMessageIndicators";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import { EvacuateDialog, evacuationAggregate, type EvacuationCandidate } from "./EvacuateDialog";
import {
  mergeEvacuationSnapshot,
  openEvacuation,
  readEvacuationUi,
  updateEvacuationUi,
  useEvacuationUi,
  type EvacuationUiState,
} from "./evacuation-ui-store";
import type { FindThreadHandoffRepository } from "./SendThreadToMachineDialog";
import { threadHotkeyFocusContext } from "../navigation/thread-action-hotkeys";
import type { ThreadHandoffTarget } from "./thread-handoff-targets";

type EvacuationApi = Pick<DesktopApi,
  | "onOpenEvacuation" | "onThreadEvacuationUpdated" | "readThreadEvacuation" | "startThreadEvacuation"
  | "cancelThreadEvacuation" | "retryFailedThreadEvacuation" | "quitApp">;

/**
 * The threads a window can move: its own, live, and not already moved.
 * Explicitly selected settled threads (from a sidebar bulk selection) stay included.
 */
export function buildEvacuationCandidates(
  threads: readonly NavigationThreadSummary[],
  projectFor: (thread: NavigationThreadSummary) => ProjectIdentity | undefined,
  queuedMessageThreadKeys?: Readonly<Record<string, ThreadQueuedMessageState>>,
  includedThreadKeys?: readonly string[],
): EvacuationCandidate[] {
  const included = includedThreadKeys?.length ? new Set(includedThreadKeys) : undefined;
  return threads
    .filter((thread) => !thread.federation && !thread.codexNativeSubAgent && !thread.archivedAt
      && !thread.lock?.continuation
      && (!thread.settledAt || Boolean(included?.has(threadSummaryIdentityKey(thread)))))
    .map((thread): EvacuationCandidate => {
      const key = threadSummaryIdentityKey(thread);
      const project = projectFor(thread);
      const hasScheduledActions = thread.scheduledStart?.state === "scheduled"
        || queuedMessageThreadKeys?.[key] === "scheduled";
      const unavailableReason = thread.lock
        ? "Locked"
        : hasScheduledActions ? "Scheduled actions" : undefined;
      return {
        key,
        backend: thread.source,
        threadId: thread.id,
        title: thread.title,
        state: thread.threadStatus === "active"
          ? "running"
          : thread.lastTurnFailedAt ? "attention" : thread.inbox?.inInbox ? "unread" : "idle",
        ...(project ? { project } : {}),
        ...(unavailableReason ? { unavailableReason } : {}),
      };
    });
}

/**
 * Move Work to Another Machine for one main window: opens when main asks
 * (the quit dialog, the app menu), from a sidebar selection or its shortcut,
 * follows the run in main, and draws the dialog. While a run goes on, the
 * dialog minimises into `EvacuationToast`. Nothing renders while it is closed.
 */
export function EvacuationHost(props: {
  desktopApi: EvacuationApi | undefined;
  threads: readonly NavigationThreadSummary[];
  queuedMessageThreadKeys?: Readonly<Record<string, ThreadQueuedMessageState>>;
  projectFor: (thread: NavigationThreadSummary) => ProjectIdentity | undefined;
  targets: readonly ThreadHandoffTarget[];
  findRepository: FindThreadHandoffRepository;
  loadTargetBackends: (instanceId: string) => Promise<BackendSummary[]>;
  showThread: (link: Pick<ResolvedThreadLink, "backend" | "threadId" | "instanceId" | "instanceLabel">) => void;
}) {
  const { desktopApi } = props;
  const isFederationViewer = isFederationViewerWindow();
  const ui = useEvacuationUi();
  const { request, snapshot } = ui;
  const [start, setStart] = useState<{ starting?: boolean; error?: string }>({});
  useEffect(() => {
    if (isFederationViewer || !desktopApi?.onOpenEvacuation) return;
    return desktopApi.onOpenEvacuation((next) => {
      setStart({});
      openEvacuation(next);
    });
  }, [desktopApi, isFederationViewer]);
  useEffect(() => {
    if (isFederationViewer || !desktopApi?.onThreadEvacuationUpdated) return;
    return desktopApi.onThreadEvacuationUpdated((next) => updateEvacuationUi((current) => {
      const merged = mergeEvacuationSnapshot(current.snapshot, next, "broadcast");
      return {
        ...current,
        snapshot: merged,
        // A minimised run that will quit comes back up for its countdown.
        ...(current.view === "toast" && merged.phase !== "running" && merged.quitWhenDone ? { view: "dialog" as const } : {}),
      };
    }));
  }, [desktopApi, isFederationViewer]);
  // The shortcut opens the dialog anywhere in a main window, as the menu item does.
  useEffect(() => {
    if (isFederationViewer) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.repeat || event.isComposing) return;
      if (threadHotkeyFocusContext(event) === "blocked") return;
      if (!keydownMatchesAction(event, "threads.move_work_to_machine", isEditableTarget(event))) return;
      event.preventDefault();
      setStart({});
      openEvacuation();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isFederationViewer]);
  const open = !isFederationViewer && ui.view === "dialog";
  useEffect(() => {
    setStart({});
  }, [open, request]);
  useEffect(() => {
    // Only a fresh open asks: a run this window already holds is followed by
    // its updates, and a late answer must never replace a newer one.
    if (!open || !desktopApi?.readThreadEvacuation || readEvacuationUi().snapshot) return;
    let cancelled = false;
    void desktopApi.readThreadEvacuation().then((current) => {
      // Only a live run replaces the picker; a finished run stays dismissed after Close.
      if (!cancelled && current?.phase === "running") {
        updateEvacuationUi((state) => {
          const merged = mergeEvacuationSnapshot(state.snapshot, current, "read");
          return merged === state.snapshot ? state : { ...state, snapshot: merged };
        });
      }
    }).catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [desktopApi, open]);
  const candidates = useMemo(
    () => (open && !snapshot
      ? buildEvacuationCandidates(props.threads, props.projectFor, props.queuedMessageThreadKeys, request?.threadKeys)
      : []),
    [open, props.projectFor, props.queuedMessageThreadKeys, props.threads, request?.threadKeys, snapshot],
  );
  if (!open || (!request && !snapshot)) return null;
  const close = (): void => {
    setStart({});
    updateEvacuationUi((current) => ({
      openId: current.openId,
      view: current.snapshot?.phase === "running" ? "toast" : "closed",
      // A finished run is done with; a running one stays as its toast.
      ...(current.snapshot?.phase === "running" ? { snapshot: current.snapshot, request: current.request } : {}),
    }));
  };
  return (
    <EvacuateDialog
      key={ui.openId}
      candidates={candidates}
      targets={props.targets}
      {...(request?.targetInstanceId ? { initialTargetId: request.targetInstanceId } : {})}
      initialQuitWhenDone={request?.quitWhenDone === true}
      {...(request?.threadKeys ? { initialSelectedKeys: request.threadKeys } : {})}
      findRepository={props.findRepository}
      loadTargetBackends={props.loadTargetBackends}
      {...(snapshot ? { snapshot } : {})}
      {...(ui.flyFrom ? { flyFrom: ui.flyFrom } : {})}
      starting={start.starting === true}
      {...(start.error ? { error: start.error } : {})}
      onStart={(next) => {
        if (!desktopApi?.startThreadEvacuation) return;
        setStart({ starting: true });
        void desktopApi.startThreadEvacuation(next).then(
          (started) => {
            updateEvacuationUi((current) => {
              const merged = mergeEvacuationSnapshot(current.snapshot, started, "start");
              const nextView = current.view === "closed"
                ? (merged.phase !== "running" && merged.quitWhenDone ? "dialog" : "toast")
                : current.view;
              return { ...current, view: nextView, snapshot: merged };
            });
            setStart({});
          },
          (error: unknown) => setStart({ error: error instanceof Error ? error.message : String(error) }),
        );
      }}
      onCancelRun={(evacuationId) => {
        void desktopApi?.cancelThreadEvacuation?.({ evacuationId });
      }}
      onRetryFailed={(evacuationId) => {
        if (!desktopApi?.retryFailedThreadEvacuation) return;
        setStart({});
        void desktopApi.retryFailedThreadEvacuation({ evacuationId }).then(
          (next) => updateEvacuationUi((current) => ({
            ...current,
            snapshot: mergeEvacuationSnapshot(current.snapshot, next, "retry"),
          })),
          (error: unknown) => setStart({ error: error instanceof Error ? error.message : String(error) }),
        );
      }}
      onOpenResult={(result) => {
        close();
        props.showThread({
          backend: result.backend,
          threadId: result.threadId,
          instanceId: result.instanceId,
          ...(snapshot?.targetLabel ? { instanceLabel: snapshot.targetLabel } : {}),
        });
      }}
      onQuit={() => {
        void desktopApi?.quitApp?.();
      }}
      onMinimise={(from) => updateEvacuationUi((current) => ({
        ...current, view: "toast", ...(from ? { flyFrom: from } : { flyFrom: undefined }),
      }))}
      onClose={close}
    />
  );
}

/** The toast card's eyebrow and title for a run. */
function evacuationToastCopy(snapshot: NonNullable<EvacuationUiState["snapshot"]>): { eyebrow: string; title: string } {
  const label = snapshot.targetLabel ?? "another machine";
  const total = snapshot.threads.length;
  const threads = `${total} ${total === 1 ? "thread" : "threads"}`;
  switch (snapshot.phase) {
    case "running":
      return { eyebrow: `Moving to ${label}`, title: `Moving ${threads} to ${label}` };
    case "done":
      return { eyebrow: "Moved", title: `Moved ${threads} to ${label}` };
    case "partial":
      return { eyebrow: "Partly moved", title: `Moved some of ${threads} to ${label}` };
    case "cancelled":
      return { eyebrow: "Move cancelled", title: `Stopped moving ${threads} to ${label}` };
  }
}

/**
 * A minimised Move Work to Another Machine run in the toast stack: the
 * handoff card's shape, with the run's aggregate ("4 of 7 moved"). Show
 * Progress flies back into the dialog. While the run goes on, the close
 * button cancels what has not moved; once it ends, it dismisses the card.
 */
export function EvacuationToast(props: { desktopApi: Pick<DesktopApi, "cancelThreadEvacuation"> | undefined }) {
  const isFederationViewer = isFederationViewerWindow();
  const ui = useEvacuationUi();
  const cardRef = useRef<HTMLElement>(null);
  const flyFrom = !isFederationViewer && ui.view === "toast" ? ui.flyFrom : undefined;
  useLayoutEffect(() => {
    if (!flyFrom || !cardRef.current) return;
    flyBetween(flyFrom, cardRef.current);
    updateEvacuationUi((current) => ({ ...current, flyFrom: undefined }));
  }, [flyFrom]);
  const snapshot = ui.snapshot;
  if (isFederationViewer || ui.view !== "toast" || !snapshot) return null;
  const { eyebrow, title } = evacuationToastCopy(snapshot);
  const aggregate = evacuationAggregate(snapshot);
  const running = snapshot.phase === "running";
  const expand = (): void => updateEvacuationUi((current) => ({
    ...current, view: "dialog", flyFrom: cardRef.current?.getBoundingClientRect(),
  }));
  const closeLabel = running ? "Cancel Remaining" : "Dismiss";
  return (
    <aside
      ref={cardRef}
      aria-live="polite"
      className="app-update-banner thread-handoff-card evacuation-card"
      data-evacuation-card={snapshot.evacuationId}
      role="status"
    >
      <div className="thread-handoff-card__head">
        <div className="app-update-banner__content">
          <p className="app-update-banner__eyebrow">{eyebrow}</p>
          <button className="thread-handoff-card__title" type="button" aria-live="off" onClick={expand}>
            {title}
          </button>
        </div>
        <div className="thread-handoff-card__icons">
          <button
            aria-label="Show progress"
            className="app-notice-toast__icon-button tooltip-target"
            data-tooltip="Show progress"
            type="button"
            onClick={expand}
          >
            <ExpandIcon size={13} />
          </button>
          <button
            aria-label={closeLabel}
            className="app-notice-toast__icon-button tooltip-target"
            data-tooltip={closeLabel}
            type="button"
            onClick={() => {
              if (running) void props.desktopApi?.cancelThreadEvacuation?.({ evacuationId: snapshot.evacuationId });
              else updateEvacuationUi((current) => ({ view: "closed", openId: current.openId }));
            }}
          >
            <CloseIcon size={13} />
          </button>
        </div>
      </div>
      <div>
        <span
          aria-label="Threads moved"
          aria-valuemax={aggregate.total}
          aria-valuemin={0}
          aria-valuenow={aggregate.moved}
          aria-valuetext={aggregate.text.replace(" · ", ", ")}
          className="app-update-banner__track evacuation-card__track"
          role="progressbar"
        >
          <i style={{ width: `${aggregate.total ? Math.round((aggregate.moved / aggregate.total) * 100) : 0}%` }} />
        </span>
        <p className="app-update-banner__meter" aria-live="off">{aggregate.text}</p>
      </div>
    </aside>
  );
}
