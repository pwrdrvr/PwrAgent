import { useEffect, useMemo, useState } from "react";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadEvacuationSnapshot } from "@pwragent/shared/contracts/thread-instance-handoff";
import type { DesktopApi } from "../../lib/desktop-api";
import type { ProjectIdentity } from "../../lib/federation-project-match";
import type { ResolvedThreadLink } from "../../lib/thread-links";
import type { ThreadQueuedMessageState } from "../../lib/useThreadQueuedMessageIndicators";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import { EvacuateDialog, type EvacuationCandidate } from "./EvacuateDialog";
import type { FindThreadHandoffRepository } from "./SendThreadToMachineDialog";
import type { ThreadHandoffTarget } from "./thread-handoff-targets";

/** What Move Work to Another Machine opens with, from the quit dialog or a menu. */
type OpenEvacuationRequest = { quitWhenDone?: boolean; targetInstanceId?: string };

type EvacuationApi = Pick<DesktopApi,
  | "onOpenEvacuation" | "onThreadEvacuationUpdated" | "readThreadEvacuation" | "startThreadEvacuation"
  | "cancelThreadEvacuation" | "retryFailedThreadEvacuation" | "quitApp">;

/** The threads a window can move: its own, live, and not already moved. */
export function buildEvacuationCandidates(
  threads: readonly NavigationThreadSummary[],
  projectFor: (thread: NavigationThreadSummary) => ProjectIdentity | undefined,
  queuedMessageThreadKeys?: Readonly<Record<string, ThreadQueuedMessageState>>,
): EvacuationCandidate[] {
  return threads
    .filter((thread) => !thread.federation && !thread.codexNativeSubAgent && !thread.archivedAt
      && !thread.settledAt && !thread.lock?.continuation)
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
 * (the quit dialog, the app menu), follows the run in main, and draws the
 * dialog. Nothing renders while it is closed.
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
  const [request, setRequest] = useState<OpenEvacuationRequest>();
  const [snapshot, setSnapshot] = useState<ThreadEvacuationSnapshot>();
  const [start, setStart] = useState<{ starting?: boolean; error?: string }>({});
  useEffect(() => {
    if (!desktopApi?.onOpenEvacuation) return;
    return desktopApi.onOpenEvacuation((next) => {
      setStart({});
      setRequest(next);
    });
  }, [desktopApi]);
  useEffect(() => {
    if (!desktopApi?.onThreadEvacuationUpdated) return;
    return desktopApi.onThreadEvacuationUpdated(setSnapshot);
  }, [desktopApi]);
  const open = request !== undefined;
  useEffect(() => {
    if (!open || !desktopApi?.readThreadEvacuation) return;
    let cancelled = false;
    void desktopApi.readThreadEvacuation().then((current) => {
      // Only a live run replaces the picker; a finished run stays dismissed after Close.
      if (!cancelled && current?.phase === "running") setSnapshot(current);
    }).catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [desktopApi, open]);
  const candidates = useMemo(
    () => (open ? buildEvacuationCandidates(props.threads, props.projectFor, props.queuedMessageThreadKeys) : []),
    [open, props.projectFor, props.queuedMessageThreadKeys, props.threads],
  );
  if (!request) return null;
  return (
    <EvacuateDialog
      candidates={candidates}
      targets={props.targets}
      {...(request.targetInstanceId ? { initialTargetId: request.targetInstanceId } : {})}
      initialQuitWhenDone={request.quitWhenDone === true}
      findRepository={props.findRepository}
      loadTargetBackends={props.loadTargetBackends}
      {...(snapshot ? { snapshot } : {})}
      starting={start.starting === true}
      {...(start.error ? { error: start.error } : {})}
      onStart={(next) => {
        if (!desktopApi?.startThreadEvacuation) return;
        setStart({ starting: true });
        void desktopApi.startThreadEvacuation(next).then(
          (started) => {
            setSnapshot(started);
            setStart({});
          },
          (error: unknown) => setStart({ error: error instanceof Error ? error.message : String(error) }),
        );
      }}
      onCancelRun={(evacuationId) => {
        void desktopApi?.cancelThreadEvacuation?.({ evacuationId });
      }}
      onRetryFailed={(evacuationId) => {
        void desktopApi?.retryFailedThreadEvacuation?.({ evacuationId }).then(setSnapshot);
      }}
      onOpenResult={(result) => {
        setRequest(undefined);
        setSnapshot((current) => current?.phase === "running" ? current : undefined);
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
      onClose={() => {
        setRequest(undefined);
        // A finished run is done with; a running one is shown again on reopen.
        setSnapshot((current) => current?.phase === "running" ? current : undefined);
      }}
    />
  );
}
