import { useCallback, useMemo, useRef, useState } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { getDesktopApi } from "../../lib/desktop-api";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import { readRendererFederationTarget } from "../../lib/federation-window";
import type { ArchiveBatchReporter, ArchiveThreadOptions, ArchivedThreadRef } from "../../lib/useThreadNavigation";
import {
  discoverArchiveSettledPlan,
  type ArchiveSettledAgeOption,
  type ArchiveSettledSelection,
} from "../navigation/archive-settled";
import type { ArchiveSettledDirectory } from "../navigation/ArchiveSettledDialog";
import { ArchiveSettledLedger, type ArchiveSettledRunView } from "./archive-settled-run";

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
    const now = Date.now();
    const results: ArchiveSettledProjectPlan[] = [];
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < scope.directories.length) {
        const directory = scope.directories[next++]!;
        try {
          const plan = await discoverArchiveSettledPlan({
            api: getDesktopApi(), directoryKey: directory.key, option: scope.option, now,
            windowTarget: readRendererFederationTarget(), loadedThreads, canArchive,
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
      failed: (thread, message) => {
        ledger.failed(threadSummaryIdentityKey({ id: thread.id, source: thread.source }), thread, message);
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

  /** Back to the plan. A run still archiving keeps going and is not dropped. */
  const reset = useCallback(() => {
    if (stateRef.current.phase === "running" && !stateRef.current.run.archivingDone) return;
    token.current += 1;
    ledgerRef.current = undefined;
    setState({ phase: "idle" });
  }, []);

  return useMemo(() => ({ state, find, toggle, start, stop, reset }), [find, reset, start, state, stop, toggle]);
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
