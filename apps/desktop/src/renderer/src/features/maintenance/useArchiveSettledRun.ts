import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { getDesktopApi } from "../../lib/desktop-api";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import { readRendererFederationTarget } from "../../lib/federation-window";
import type { ArchiveBatchReporter, ArchiveThreadOptions, ArchivedThreadRef } from "../../lib/useThreadNavigation";
import { formatDirectoryDisplayLabel } from "../../lib/scratch-workspace-labels";
import {
  ARCHIVE_SETTLED_AGE_OPTIONS,
  discoverArchiveSettledPlan,
  indexLoadedThreads,
  settledThreadArchivable,
  type ArchiveSettledAgeOption,
  type ArchiveSettledSelection,
} from "../navigation/archive-settled";
import type { ArchiveSettledDirectory } from "../navigation/ArchiveSettledDialog";
import type { ArchiveCleanupProgress } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadMaintenanceRunItem } from "@pwragent/shared/thread-maintenance";
import type { ArchiveCleanupSlots } from "../../lib/archive-cleanup-notice";
import type { AppNoticeToastNotice } from "../notifications/AppNoticeToast";
import { ArchiveSettledLedger, type ArchiveSettledOutcomeGroup, type ArchiveSettledRunView } from "./archive-settled-run";
import type { ThreadMaintenanceLaunchRequest, ThreadMaintenanceSessionController } from "./thread-maintenance-session";

/** The owner's cleanup queue, as the archive cleanup notice draws it. */
export type ArchiveSettledCleanup = { progress: ArchiveCleanupProgress; slots: ArchiveCleanupSlots };

/** What to look in: one project from the sidebar, or every project. */
export type ArchiveSettledScope = {
  option: ArchiveSettledAgeOption;
  directories: readonly ArchiveSettledDirectory[];
  /** Set when the scope is one project. */
  project?: ArchiveSettledDirectory;
};

export type ArchiveSettledProjectPlan = {
  directory: ArchiveSettledDirectory;
  plan?: ArchiveSettledSelection;
  error?: string;
};

export type ArchiveSettledState =
  | { phase: "idle" }
  | { phase: "finding"; scope: ArchiveSettledScope; checked: number }
  | { phase: "review"; scope: ArchiveSettledScope; projects: readonly ArchiveSettledProjectPlan[]; selected: ReadonlySet<string> }
  | {
      phase: "running";
      scope: ArchiveSettledScope;
      projects: readonly ArchiveSettledProjectPlan[];
      selected: ReadonlySet<string>;
      run: ArchiveSettledRunView;
    };

/** Projects searched at once when the scope is every project. */
const FIND_CONCURRENCY = 3;

/** Threads the selected projects would archive, and the settled threads
 * that stay because they are busy. */
export function selectedTotals(projects: readonly ArchiveSettledProjectPlan[], selected: ReadonlySet<string>) {
  let threads = 0;
  let subthreads = 0;
  let staying = 0;
  let count = 0;
  for (const project of projects) {
    if (!project.plan || !selected.has(project.directory.key)) continue;
    count += 1;
    threads += project.plan.totalCount;
    subthreads += project.plan.descendantCount;
    staying += project.plan.skippedCount;
  }
  return { threads, subthreads, staying, projects: count };
}

/**
 * Archive Settled as a Thread Maintenance run. It lives in App, not in the
 * dialog, so minimizing, closing or switching tabs never loses a run that is
 * still archiving. The archive itself is the sidebar's: the same discovery
 * per project and the same sequential, descendant-first archive.
 */
export function useArchiveSettledRun(params: {
  loadedThreads: readonly NavigationThreadSummary[];
  canArchive: (thread: NavigationThreadSummary) => boolean;
  archiveThreads?: (threads: NavigationThreadSummary[], options?: ArchiveThreadOptions) => Promise<ArchivedThreadRef[]>;
  /** The archived threads once the run stops archiving, for Undo, as the
   * sidebar offers after its own archive. */
  onArchived?: (archived: ArchivedThreadRef[]) => void;
}) {
  const [state, setState] = useState<ArchiveSettledState>({ phase: "idle" });
  const stateRef = useRef(state);
  stateRef.current = state;
  const inputs = useRef(params);
  inputs.current = params;
  const token = useRef(0);
  const ledgerRef = useRef<ArchiveSettledLedger | undefined>(undefined);

  const find = useCallback((scope: ArchiveSettledScope) => {
    if (stateRef.current.phase === "running" && !stateRef.current.run.finished) return;
    const current = ++token.current;
    ledgerRef.current = undefined;
    setState({ phase: "finding", scope, checked: 0 });
    // Frozen for this search: the review acts on exactly what it found.
    const { loadedThreads, canArchive } = inputs.current;
    const loadedIndex = indexLoadedThreads(loadedThreads);
    const now = Date.now();
    const results: ArchiveSettledProjectPlan[] = [];
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < scope.directories.length) {
        const directory = scope.directories[next++]!;
        try {
          const plan = await discoverArchiveSettledPlan({
            api: getDesktopApi(), directoryKey: directory.key, option: scope.option, now,
            windowTarget: readRendererFederationTarget(), loadedThreads, loadedIndex, canArchive,
          });
          results.push({ directory, plan });
        } catch (error) {
          results.push({ directory, error: error instanceof Error ? error.message : String(error) });
        }
        if (token.current !== current) return;
        setState((state) => state.phase === "finding" ? { ...state, checked: results.length } : state);
      }
    };
    void Promise.all(Array.from({ length: Math.min(FIND_CONCURRENCY, scope.directories.length) }, worker)).then(() => {
      if (token.current !== current) return;
      // A one-project search keeps its project to say "none found"; every
      // project lists only those with something to say.
      const projects = (scope.project ? results : results.filter((project) =>
        project.error || (project.plan && (project.plan.totalCount > 0 || project.plan.skippedCount > 0))))
        .sort((left, right) => (right.plan?.totalCount ?? -1) - (left.plan?.totalCount ?? -1)
          || left.directory.label.localeCompare(right.directory.label));
      setState({
        phase: "review", scope, projects,
        selected: new Set(projects.filter((project) => project.plan?.totalCount).map((project) => project.directory.key)),
      });
    });
  }, []);

  const toggle = useCallback((key: string) => {
    setState((state) => {
      if (state.phase !== "review") return state;
      const selected = new Set(state.selected);
      if (!selected.delete(key)) selected.add(key);
      return { ...state, selected };
    });
  }, []);

  const start = useCallback(() => {
    const review = stateRef.current;
    const archiveThreads = inputs.current.archiveThreads;
    if (review.phase !== "review" || !archiveThreads) return;
    const order: NavigationThreadSummary[] = [];
    const prerequisites = new Map<string, readonly string[]>();
    for (const project of review.projects) {
      if (!project.plan || !review.selected.has(project.directory.key)) continue;
      order.push(...project.plan.archiveOrder);
      for (const [key, value] of project.plan.prerequisiteKeysByThreadKey) prerequisites.set(key, value);
    }
    if (order.length === 0) return;
    const current = ++token.current;
    const ledger = new ArchiveSettledLedger(order.length);
    ledgerRef.current = ledger;
    const publish = (): void => {
      if (token.current !== current) return;
      setState((state) => state.phase === "running" ? { ...state, run: ledger.view() } : state);
    };
    const reporter: ArchiveBatchReporter = {
      archived: (thread, result) => { ledger.archived(thread, result); publish(); },
      cleanupCompleted: (key, completion) => { ledger.cleanupCompleted(key, completion); publish(); },
      cleanupAbandoned: (key) => { ledger.cleanupAbandoned(key); publish(); },
      failed: (thread, message) => {
        ledger.failed(threadSummaryIdentityKey(thread), thread, message);
        publish();
      },
      stopRequested: () => ledger.stopping,
    };
    setState({ phase: "running", scope: review.scope, projects: review.projects, selected: review.selected, run: ledger.view() });
    void archiveThreads(order, {
      includeSubthreads: false, sequential: true, prerequisiteKeysByThreadKey: prerequisites, reporter,
    }).then((archived) => {
      if (archived.length) inputs.current.onArchived?.(archived);
    }, () => undefined).finally(() => {
      ledger.finishArchiving();
      publish();
    });
  }, []);

  const stop = useCallback(() => {
    ledgerRef.current?.stop();
    const ledger = ledgerRef.current;
    if (ledger) setState((state) => state.phase === "running" ? { ...state, run: ledger.view() } : state);
  }, []);

  const startUnlock = useCallback((
    order: number,
    runGroups?: readonly ArchiveSettledOutcomeGroup[],
  ): boolean => {
    const ledger = ledgerRef.current;
    if (!ledger || (runGroups && !ledger.ownsGroups(runGroups))) return false;
    if (!ledger.startUnlock(order)) return false;
    setState((state) => state.phase === "running" ? { ...state, run: ledger.view() } : state);
    return true;
  }, []);

  const recordUnlock = useCallback((
    order: number,
    item: ThreadMaintenanceRunItem,
    runGroups?: readonly ArchiveSettledOutcomeGroup[],
  ) => {
    const ledger = ledgerRef.current;
    if (!ledger || (runGroups && !ledger.ownsGroups(runGroups))) return;
    ledger.recordUnlock(order, item);
    setState((state) => state.phase === "running" ? { ...state, run: ledger.view() } : state);
  }, []);

  /** Back to the plan. A run still archiving keeps going and is not dropped. */
  const reset = useCallback(() => {
    if (stateRef.current.phase === "running" && !stateRef.current.run.archivingDone) return;
    token.current += 1;
    ledgerRef.current = undefined;
    setState({ phase: "idle" });
  }, []);

  return useMemo(() => ({ state, find, toggle, start, stop, reset, startUnlock, recordUnlock }), [
    find, recordUnlock, reset, start, startUnlock, state, stop, toggle,
  ]);
}

export type ArchiveSettledController = ReturnType<typeof useArchiveSettledRun>;

/** Archiving, or waiting on cleanup the run started. */
export function archiveSettledBusy(state: ArchiveSettledState): boolean {
  return state.phase === "running" && !state.run.finished;
}

/** Still archiving: the one time closing must not end the session. */
export function archiveSettledArchiving(state: ArchiveSettledState): boolean {
  return state.phase === "running" && !state.run.archivingDone;
}

export type ThreadMaintenanceAccess = {
  /** File → Thread Maintenance…: this machine's scan and run. */
  canMaintainThreads: boolean;
  /** The sidebar's Archive Settled, which a window fronting a peer offers
   * too: it archives the peer's threads through the peer. */
  canArchiveSettled: boolean;
  /** The peer this window fronts, whose own threads use `backends`. */
  windowInstanceId?: string;
};

/** What this window offers. Thread maintenance works on this machine's
 * threads, so a window fronting a peer has only Archive Settled. */
export function threadMaintenanceAccess(scanAvailable: boolean): ThreadMaintenanceAccess {
  const target = readRendererFederationTarget();
  if (!target) return { canMaintainThreads: scanAvailable, canArchiveSettled: scanAvailable };
  return { canMaintainThreads: false, canArchiveSettled: true, windowInstanceId: target.instanceId };
}

/**
 * App's half of Archive Settled in Thread Maintenance: the run, the launcher
 * that starts a sidebar request's search, the reset when the session ends,
 * and the dialog's `settled` prop. Kept out of the app shell so the shell
 * stays inside its render-function budget.
 */
export function useThreadMaintenanceArchiveSettled(
  threadMaintenance: ThreadMaintenanceSessionController,
  access: ThreadMaintenanceAccess,
  /** The shell's thread navigation, passed whole to keep the shell small. */
  navigation: {
    threads: readonly NavigationThreadSummary[];
    directories: readonly { key: string; kind: string; label: string }[];
    archiveThreads?: (threads: NavigationThreadSummary[], options?: ArchiveThreadOptions) => Promise<ArchivedThreadRef[]>;
    archiveCleanupProgress?: ArchiveSettledCleanup;
    archiveCleanupProgressNotice?: AppNoticeToastNotice;
  },
  backends: readonly BackendSummary[],
  remoteBackends?: ReadonlyMap<string, readonly BackendSummary[]>,
) {
  const params = {
    loadedThreads: navigation.threads,
    directories: navigation.directories,
    archiveThreads: navigation.archiveThreads,
    cleanup: navigation.archiveCleanupProgress,
  };
  const { canMaintainThreads, canArchiveSettled, windowInstanceId } = access;
  const canArchive = useMemo(
    () => settledThreadArchivable(backends, remoteBackends, windowInstanceId),
    [backends, remoteBackends, windowInstanceId],
  );
  // The shell's Undo is declared after this hook; it is read when a run ends.
  const offerArchiveUndoRef = useRef<(archived: ArchivedThreadRef[], details: { title?: string }) => void>(undefined);
  const archiveSettled = useArchiveSettledRun({
    loadedThreads: params.loadedThreads,
    canArchive,
    ...(params.archiveThreads ? { archiveThreads: params.archiveThreads } : {}),
    onArchived: (archived) => offerArchiveUndoRef.current?.(archived, {}),
  });
  const directories = useMemo(() => params.directories.map((directory) => ({
    key: directory.key,
    kind: directory.kind,
    label: formatDirectoryDisplayLabel(directory) ?? directory.label,
  })), [params.directories]);
  const { find, reset } = archiveSettled;
  const launch = threadMaintenance.launch;
  const maintenancePhase = threadMaintenance.status?.phase;
  const openThreadMaintenance = useCallback((request: ThreadMaintenanceLaunchRequest = {}) => {
    const settled = request.settled;
    // A window fronting a peer runs only the sidebar's Archive Settled.
    if (settled ? !canArchiveSettled : !canMaintainThreads) return;
    // A session at work is only reopened; otherwise the sidebar's project
    // and age start a fresh search.
    if (settled && maintenancePhase !== "scanning" && maintenancePhase !== "running") {
      find({
        option: ARCHIVE_SETTLED_AGE_OPTIONS.find((option) => option.id === settled.optionId) ?? ARCHIVE_SETTLED_AGE_OPTIONS[1]!,
        directories: [settled.directory],
        project: settled.directory,
      });
    }
    launch(request);
  }, [canArchiveSettled, canMaintainThreads, find, launch, maintenancePhase]);
  const openArchiveSettled = useCallback((directory: ArchiveSettledDirectory, option: ArchiveSettledAgeOption) => {
    openThreadMaintenance({ settled: { directory, optionId: option.id } });
  }, [openThreadMaintenance]);
  // Ending the session ends a finished or unstarted Archive Settled with it.
  const maintenanceOpen = Boolean(threadMaintenance.session);
  useEffect(() => {
    if (!maintenanceOpen) reset();
  }, [maintenanceOpen, reset]);
  const session = threadMaintenance.session;
  const dialogSettled = {
    controller: archiveSettled,
    directories,
    ...(params.cleanup ? { cleanup: params.cleanup } : {}),
    ...(session?.settled?.request ? { project: session.settled.request.directory } : {}),
    open: Boolean(session?.settled),
    compact: session?.settled?.compact === true,
    // The full dialog is Thread maintenance, which a peer's window lacks.
    ...(canMaintainThreads ? {
      onExpand: () => {
        threadMaintenance.expand();
        // "All projects…" from a one-project review searches every project.
        if (archiveSettled.state.phase === "review") find({ option: archiveSettled.state.scope.option, directories });
      },
    } : {}),
  };
  return {
    archiveSettled, openThreadMaintenance, offerArchiveUndoRef, dialogSettled,
    /** For the sidebar's Archive Settled ▸ menu; absent where it cannot run. */
    openArchiveSettled: canArchiveSettled ? openArchiveSettled : undefined,
    /** The session can only be Archive Settled: no scan, no local run. */
    settledOnly: !canMaintainThreads,
    /** The cleanup card, hidden while the run draws the queue itself, so one
     * batch never shows two cards. */
    cleanupNotice: archiveSettledBusy(archiveSettled.state) ? undefined : navigation.archiveCleanupProgressNotice,
    noticeProps: {
      settled: archiveSettled,
      ...(params.cleanup ? { cleanup: params.cleanup } : {}),
      ...(!canMaintainThreads ? { settledOnly: true } : {}),
    },
  };
}
