import { app } from "electron";
import {
  buildThreadIdentityKey,
  parseThreadIdentityKey,
  type NavigationThreadSummary,
  type RemoteThreadPin,
} from "@pwragent/shared/contracts/navigation";
import {
  type AppServerBackendKind,
  type AppServerThreadTitleSource,
} from "@pwragent/shared/contracts/normalized-app-server";
import { type FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import { getDesktopBackendRegistry } from "../app-server/backend-registry";
import {
  listRunningDetachedCommands,
  terminateAllCodexEnvironmentDetachedCommands,
  type DetachedCommandSummary,
} from "../app-server/codex-environment-runtime";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import { getDesktopAutomationService } from "../automations/desktop-automation-service";
import { runQuietRestart } from "./quiet-restart";
import { getDesktopFederationRuntime } from "../federation/federation-runtime";
import { getIntegratedTerminalQuitSnapshot } from "./ipc/integrated-terminal";
import { isThreadEvacuationRunning } from "./ipc/federation-thread-evacuation";
import { getMainLogger } from "../log";
import {
  byQuitTerminal,
  type IntegratedTerminalQuitThread,
} from "../terminal/integrated-terminal-service";
import { getDesktopSettingsService } from "../settings/desktop-settings-singleton";
import { requestOpenEvacuation } from "./window-open-evacuation";
import {
  focusActiveQuitConfirmationDialog,
  showQuitConfirmationDialog,
  type QuitConfirmationDialogResult,
  type QuitConfirmationDialogSnapshot,
} from "./quit-confirmation-dialog";
import type {
  QuitBlockerItem,
  QuitBlockerQueueSnapshot,
} from "../../shared/quit-blockers";

export type { QuitBlockerItem };

export const QUIT_CONFIRMATION_COUNTDOWN_SECONDS = 10;

export type QuitRequestSource =
  | "before-quit"
  | "ipc"
  | "agent-tool"
  | "main-window-closed"
  | "menu"
  | "signal"
  | "update-install"
  | "window-all-closed";

export type RequestQuitOptions = {
  performQuit?: () => void;
  /**
   * Authorize an update after confirmation, before committing shutdown. A
   * promise keeps the quit decision open, without blocking the main process,
   * until it settles; a boolean decides without yielding.
   */
  beforeQuit?: () => boolean | Promise<boolean>;
  source: QuitRequestSource;
  /** Use bounded checkpoint-and-continue after the normal quit decision. */
  quietRestart?: boolean;
  /** Trusted app-management authorization; never a renderer or model-supplied flag. */
  authorizeAgent?: () => Promise<boolean>;
  /** Atomically hold new work for a chat-approved install. Undefined means work is already being admitted. */
  holdIdleUpdateAdmission?: () => (() => void) | undefined;
};

export type QuitBlockerSnapshot = {
  count: number;
  terminalSessionCount: number;
  terminalThreadKeys: string[];
  threadIds: string[];
  actionRunCount: number;
  automationRunCount?: number;
  archiveCleanupCount?: number;
  evacuationRunning?: boolean;
  items: QuitBlockerItem[];
};

export type QuitManagerDependencies = {
  confirm?: (params: {
    countdownSeconds: number;
    federationPeerCount?: number;
    onCountdownChanged?: (deadlineAt: number | null) => void;
    inProgressThreadCount: number;
    terminalSessionCount: number;
    actionRunCount?: number;
    archiveCleanupCount?: number;
    evacuationRunning?: boolean;
    items?: QuitBlockerItem[];
    refresh?: () => Promise<QuitConfirmationDialogSnapshot>;
    quietRestart?: () => Promise<boolean>;
    moveWork?: () => void;
  }) => Promise<QuitConfirmationDialogResult>;
  /**
   * Raise the confirmation prompt that is already open. Returns false when
   * there is nothing to raise. See the `promptPromise` branch in `requestQuit`.
   */
  focusPendingConfirmation?: () => boolean;
  getFederationPeerCount?: () => number;
  announceShutdown?: (deadlineAt: number | null) => void;
  cancelShutdown?: () => void;
  commitShutdown?: () => void;
  getConfirmationEnabled: () => boolean;
  getQuitBlockers: () => QuitBlockerSnapshot;
  /** Bounded registry provenance, captured only for a new quit request. */
  getBlockerDiagnostics?: () => unknown;
  /**
   * Quiet & Continue After Restart: stop running work so each thread
   * continues after the next launch. Offered by the dialog only when set.
   * A failed initial checkpoint refuses the quit and restores admission.
   */
  quietForRestart?: () => Promise<void>;
  resumeAfterCancelledQuietRestart?: () => void;
  /**
   * Move Work to Another Machine: returns an opener when a federation peer
   * can take this machine's threads, read when the dialog opens. Choosing
   * it cancels the quit and opens that dialog set to quit when done.
   */
  moveWorkOpener?: () => (() => void) | undefined;
  /** Hold new automation launches until quitting proceeds or the prompt closes. */
  quiesceAutomationDispatch?: () => () => Promise<void> | void;
  /**
   * Best-effort thread-title lookup for the dialog's links, keyed by
   * `quitBlockerTitleKey`. Takes whole items rather than thread keys because
   * naming a row requires knowing which instance owns it.
   */
  resolveThreadTitles?: (
    items: QuitBlockerItem[],
  ) => Promise<Map<string, string>>;
  log: {
    info?: (message: string, meta?: Record<string, unknown>) => void;
    warn?: (message: string, meta?: Record<string, unknown>) => void;
  };
  performQuit: () => void;
};

/** Titles are a nicety; quitting must not hang on optional cache/store reads. */
const QUIT_TITLE_RESOLVE_TIMEOUT_MS = 1_500;

export type QuitManager = {
  allowImmediateQuit: () => void;
  isQuitAllowed: () => boolean;
  requestQuit: (options: RequestQuitOptions) => Promise<boolean>;
};

export function createQuitManager(
  dependencies: QuitManagerDependencies,
): QuitManager {
  let quitAllowed = false;
  let committedPerformQuit: (() => void) | undefined;
  let immediateDecisionInProgress = false;
  let pendingBeforeQuit: (() => boolean | Promise<boolean>) | undefined;
  let pendingPerformQuit: (() => void) | undefined;
  let promptPromise: Promise<boolean> | undefined;
  let activePromptId = 0;
  let nextPromptId = 0;

  const resumeAutomationDispatchAfterPrompt = (
    resumeAutomationDispatch: (() => Promise<void> | void) | undefined,
  ): void => {
    if (!resumeAutomationDispatch) return;
    void Promise.resolve()
      .then(() => resumeAutomationDispatch())
      .catch((error: unknown) => {
        dependencies.log.warn?.("automation dispatch resume failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  };

  const requestQuit = async (options: RequestQuitOptions): Promise<boolean> => {
    const holdIdleUpdateAdmission = options.holdIdleUpdateAdmission;
    if (holdIdleUpdateAdmission && (options.source !== "update-install"
      || !options.authorizeAgent || !options.beforeQuit || !options.performQuit || options.quietRestart)) return false;
    if (quitAllowed) return !options.performQuit || options.performQuit === committedPerformQuit;
    if (immediateDecisionInProgress) return false;
    if (options.quietRestart && !dependencies.quietForRestart) throw new Error("Quiet restart is unavailable on this host.");
    // Ownership precedes the idle check. Work may finish while the prompt is
    // open; that must not let another request bypass it or change its action.
    if (promptPromise) {
      const raised = dependencies.focusPendingConfirmation?.() ?? false;
      dependencies.log.info?.("quit requested while confirmation is open", { raisedConfirmation: raised, source: options.source });
      if (options.performQuit && options.performQuit !== pendingPerformQuit) return false;
      return await promptPromise;
    }

    const commitImmediateQuit = (): true => {
      committedPerformQuit = options.performQuit ?? dependencies.performQuit;
      quitAllowed = true;
      committedPerformQuit();
      return true;
    };
    const immediateQuit = (): boolean | Promise<boolean> => {
      immediateDecisionInProgress = true;
      let decidedSynchronously = true;
      try {
        const authorized = options.beforeQuit?.() ?? true;
        if (typeof authorized === "boolean") return authorized && commitImmediateQuit();
        // An asynchronous authorization (a Linux package install) keeps this
        // decision open: other requests are refused until it settles.
        decidedSynchronously = false;
        return authorized.then(
          (ok) => {
            immediateDecisionInProgress = false;
            if (!ok) return false;
            // The app stayed usable while the package installed, so work may
            // have started since the idle check. Decide again, without
            // repeating the install: idle still commits without yielding,
            // and new work gets the ordinary confirmation.
            dependencies.log.info?.("rechecking quit after asynchronous authorization", { source: options.source });
            return requestQuit({ ...options, beforeQuit: undefined });
          },
          (error: unknown) => {
            immediateDecisionInProgress = false;
            throw error;
          },
        );
      } finally {
        if (decidedSynchronously) immediateDecisionInProgress = false;
      }
    };

    const quietQuit = (): Promise<boolean> => {
      pendingPerformQuit = options.performQuit ?? dependencies.performQuit;
      const resumeAutomationDispatch = dependencies.quiesceAutomationDispatch?.();
      let quietPrepared = false;
      let releaseIdleUpdateAdmission: (() => void) | undefined;
      const pending = Promise.resolve().then(async () => {
        if (options.authorizeAgent && !await options.authorizeAgent()) return false;
        if (holdIdleUpdateAdmission) {
          releaseIdleUpdateAdmission = holdIdleUpdateAdmission();
          if (!releaseIdleUpdateAdmission || dependencies.getQuitBlockers().count > 0) return false;
        }
        if (options.beforeQuit) {
          // A boolean answer decides without yielding; only an install awaits.
          const authorized = options.beforeQuit();
          if (!(typeof authorized === "boolean" ? authorized : await authorized)) return false;
        }
        if (options.quietRestart) {
          await dependencies.quietForRestart?.();
          quietPrepared = true;
        }
        // The idle path checks authorization, holds admission and commits
        // without yielding between the blocker snapshot and native handoff.
        if (!holdIdleUpdateAdmission && options.authorizeAgent) {
          if (!await options.authorizeAgent()) return false;
          const authorized = options.beforeQuit?.() ?? true;
          if (!(typeof authorized === "boolean" ? authorized : await authorized)) return false;
        }
        dependencies.commitShutdown?.();
        committedPerformQuit = pendingPerformQuit;
        quitAllowed = true;
        committedPerformQuit?.();
        return true;
      }).finally(() => {
        promptPromise = undefined;
        pendingPerformQuit = undefined;
        if (!quitAllowed) {
          releaseIdleUpdateAdmission?.();
          if (quietPrepared) dependencies.resumeAfterCancelledQuietRestart?.();
          dependencies.cancelShutdown?.();
          resumeAutomationDispatchAfterPrompt(resumeAutomationDispatch);
        }
      });
      promptPromise = pending;
      return pending;
    };

    // The authenticated owner already chose this operation in chat. Claim
    // quit ownership before awaiting authorization, and retain quiet/recheck semantics.
    if (options.authorizeAgent) return await quietQuit();

    const snapshot = dependencies.getQuitBlockers();
    const federationPeerCount = dependencies.getFederationPeerCount?.() ?? 0;
    if (snapshot.count <= 0 && federationPeerCount === 0) {
      dependencies.log.info?.("quit requested with no active work", {
        source: options.source,
      });
      if (options.quietRestart) return await quietQuit();
      return immediateQuit();
    }

    if (!promptPromise && dependencies.getBlockerDiagnostics) {
      try {
        dependencies.log.info?.("quit blocker provenance", {
          diagnostics: JSON.stringify(dependencies.getBlockerDiagnostics()),
        });
      } catch {
        dependencies.log.warn?.("quit blocker provenance unavailable");
      }
    }

    if (!dependencies.getConfirmationEnabled() && federationPeerCount === 0) {
      dependencies.log.warn?.(
        "quit requested with active work; confirmation disabled",
        {
          count: snapshot.count,
          actionRunCount: snapshot.actionRunCount,
          ...(snapshot.archiveCleanupCount ? { archiveCleanupCount: snapshot.archiveCleanupCount } : {}),
          ...(snapshot.evacuationRunning ? { evacuationRunning: true } : {}),
          automationRunCount: snapshot.automationRunCount ?? 0,
          source: options.source,
          terminalSessionCount: snapshot.terminalSessionCount,
          terminalThreadKeys: snapshot.terminalThreadKeys,
          threadIds: snapshot.threadIds,
        },
      );
      if (options.quietRestart) return await quietQuit();
      return immediateQuit();
    }

    dependencies.log.warn?.(snapshot.count ? "quit requested with active work" : "quit requested with connected federation peers", {
      federationPeerCount,
      count: snapshot.count,
      actionRunCount: snapshot.actionRunCount,
      ...(snapshot.archiveCleanupCount ? { archiveCleanupCount: snapshot.archiveCleanupCount } : {}),
      ...(snapshot.evacuationRunning ? { evacuationRunning: true } : {}),
      automationRunCount: snapshot.automationRunCount ?? 0,
      source: options.source,
      terminalSessionCount: snapshot.terminalSessionCount,
      terminalThreadKeys: snapshot.terminalThreadKeys,
      threadIds: snapshot.threadIds,
    });

    pendingPerformQuit = options.performQuit ?? dependencies.performQuit;
    pendingBeforeQuit = options.beforeQuit;
    const promptId = nextPromptId + 1;
    nextPromptId = promptId;
    activePromptId = promptId;
    const clearPrompt = (): void => {
      if (activePromptId !== promptId) return;
      activePromptId = 0;
      promptPromise = undefined;
    };
    const currentPrompt = (async () => {
      const resumeAutomationDispatch = dependencies.quiesceAutomationDispatch?.();
      // Skip the round trip entirely when there is nothing to title, so the
      // no-resolver path reaches `confirm` without an extra microtask hop.
      const items =
        dependencies.resolveThreadTitles && snapshot.items.length > 0
          ? await withResolvedTitles(
              snapshot.items,
              dependencies.resolveThreadTitles,
              dependencies.log,
            )
          : snapshot.items;
      let resolution: QuitConfirmationDialogResult;
      let recheckAfterAuthorization = false;
      // An update's authorization runs before the quiet restart stops any
      // work, so a refusal leaves everything running and the prompt open.
      let beforeQuitAuthorized = false;
      const quietForRestart = dependencies.quietForRestart;
      let quietPromise: Promise<boolean> | undefined;
      const quietRestart = quietForRestart
        ? (): Promise<boolean> => quietPromise ??= (async (): Promise<boolean> => {
            // Publish ownership before any host callback can re-enter quit.
            await Promise.resolve();
            const authorized = pendingBeforeQuit?.() ?? true;
            if (!(typeof authorized === "boolean" ? authorized : await authorized)) return false;
            beforeQuitAuthorized = true;
            try {
              await quietForRestart();
            } catch (error) {
              dependencies.log.warn?.("quiet restart failed; cancelling quit", {
                error: error instanceof Error ? error.message : String(error),
              });
              return false;
            }
            return true;
          })()
        : undefined;
      const moveWork = (snapshot.threadIds.length > 0 || snapshot.evacuationRunning) ? dependencies.moveWorkOpener?.() : undefined;
      try {
        resolution = await (dependencies.confirm ?? showQuitConfirmationDialog)({
          countdownSeconds: QUIT_CONFIRMATION_COUNTDOWN_SECONDS,
          federationPeerCount,
          onCountdownChanged: dependencies.announceShutdown,
          inProgressThreadCount: snapshot.threadIds.length,
          automationRunCount: snapshot.automationRunCount ?? 0,
          terminalSessionCount: snapshot.terminalSessionCount,
          actionRunCount: snapshot.actionRunCount,
          ...(snapshot.archiveCleanupCount ? { archiveCleanupCount: snapshot.archiveCleanupCount } : {}),
          ...(snapshot.evacuationRunning ? { evacuationRunning: true } : {}),
          items,
          refresh: async () =>
            await buildQuitConfirmationSnapshot(
              dependencies.getQuitBlockers(),
              dependencies.resolveThreadTitles,
              dependencies.log,
            ),
          ...(quietRestart ? { quietRestart } : {}),
          ...(moveWork ? { moveWork } : {}),
        });
        // Quit Now is the operator's explicit override of the quiet default.
        if (resolution === "countdown-expired" && options.quietRestart && quietRestart) {
          if (!await quietRestart()) resolution = "manual-cancel";
        }
        if (
          resolution !== "manual-cancel"
          && resolution !== "move-work"
          && !beforeQuitAuthorized
          && pendingBeforeQuit
        ) {
          const authorized = pendingBeforeQuit();
          if (typeof authorized === "boolean") {
            if (!authorized) resolution = "manual-cancel";
          } else if (!await authorized) {
            resolution = "manual-cancel";
          } else if (workStartedSince(snapshot, dependencies.getQuitBlockers())) {
            // The operator confirmed ending the work shown, and the app
            // stayed usable while the package installed. Work that started
            // since then was never shown, so it gets its own confirmation.
            recheckAfterAuthorization = true;
          }
        }
      } catch (error) {
        dependencies.cancelShutdown?.();
        pendingBeforeQuit = undefined;
        pendingPerformQuit = undefined;
        clearPrompt();
        resumeAutomationDispatchAfterPrompt(resumeAutomationDispatch);
        throw error;
      }
      dependencies.log.warn?.("quit confirmation resolved", {
        count: snapshot.count,
        actionRunCount: snapshot.actionRunCount,
        ...(snapshot.archiveCleanupCount ? { archiveCleanupCount: snapshot.archiveCleanupCount } : {}),
        ...(snapshot.evacuationRunning ? { evacuationRunning: true } : {}),
        automationRunCount: snapshot.automationRunCount ?? 0,
        resolution,
        source: options.source,
        terminalSessionCount: snapshot.terminalSessionCount,
        terminalThreadKeys: snapshot.terminalThreadKeys,
        threadIds: snapshot.threadIds,
      });
      if (resolution === "manual-cancel" || resolution === "move-work" || recheckAfterAuthorization) {
        dependencies.cancelShutdown?.();
        pendingPerformQuit = undefined;
        pendingBeforeQuit = undefined;
        // The dialog is already gone. Release this prompt before gates and
        // backend submissions resume so a new quit request can open a visible
        // confirmation instead of joining work nobody can see.
        clearPrompt();
        if (!recheckAfterAuthorization) {
          resumeAutomationDispatchAfterPrompt(resumeAutomationDispatch);
          return false;
        }
        // Decide again without repeating the install. The new decision
        // quiesces dispatch before this one resumes it, and pauses nest.
        dependencies.log.info?.("rechecking quit after work started during authorization", { source: options.source });
        const decided = requestQuit({ ...options, beforeQuit: undefined });
        resumeAutomationDispatchAfterPrompt(resumeAutomationDispatch);
        return await decided;
      }
      dependencies.commitShutdown?.();
      committedPerformQuit = pendingPerformQuit ?? dependencies.performQuit;
      quitAllowed = true;
      committedPerformQuit();
      pendingPerformQuit = undefined;
      pendingBeforeQuit = undefined;
      return true;
    })();
    promptPromise = currentPrompt;

    try {
      return await currentPrompt;
    } finally {
      clearPrompt();
    }
  };

  return {
    allowImmediateQuit: () => {
      quitAllowed = true;
    },
    isQuitAllowed: () => quitAllowed,
    requestQuit,
  };
}

/** Whether `current` holds work that the confirmed snapshot did not show. */
export function workStartedSince(confirmed: QuitBlockerSnapshot, current: QuitBlockerSnapshot): boolean {
  const shownThreads = new Set(confirmed.threadIds);
  const shownTerminals = new Set(confirmed.terminalThreadKeys);
  return current.threadIds.some((threadId) => !shownThreads.has(threadId))
    || current.terminalThreadKeys.some((key) => !shownTerminals.has(key))
    || current.terminalSessionCount > confirmed.terminalSessionCount
    || current.actionRunCount > confirmed.actionRunCount
    || (current.automationRunCount ?? 0) > (confirmed.automationRunCount ?? 0)
    || (current.archiveCleanupCount ?? 0) > (confirmed.archiveCleanupCount ?? 0)
    || (current.evacuationRunning === true && confirmed.evacuationRunning !== true);
}

export async function buildQuitConfirmationSnapshot(
  snapshot: QuitBlockerSnapshot,
  resolveThreadTitles: QuitManagerDependencies["resolveThreadTitles"],
  log: QuitManagerDependencies["log"],
): Promise<QuitConfirmationDialogSnapshot> {
  const items =
    resolveThreadTitles && snapshot.items.some((item) => !item.title)
      ? await withResolvedTitles(snapshot.items, resolveThreadTitles, log)
      : snapshot.items;
  return {
    inProgressThreadCount: snapshot.threadIds.length,
    automationRunCount: snapshot.automationRunCount ?? 0,
    terminalSessionCount: snapshot.terminalSessionCount,
    actionRunCount: snapshot.actionRunCount,
    ...(snapshot.archiveCleanupCount ? { archiveCleanupCount: snapshot.archiveCleanupCount } : {}),
    ...(snapshot.evacuationRunning ? { evacuationRunning: true } : {}),
    items,
  };
}

export function buildQuitBlockerSnapshot(params: {
  inProgressThreads: {
    count: number;
    threadIds: string[];
    subAgentThreadKeys?: string[];
    threadTitles?: Record<string, string>;
    automationRuns?: Array<{
      agentThreadId: string;
      automationName?: string;
      automationRunId: string;
      backend: AppServerBackendKind;
      startedAt: number;
    }>;
  };
  terminalSessions: {
    count: number;
    threads: IntegratedTerminalQuitThread[];
  };
  actionRuns?: DetachedCommandSummary[];
  archiveCleanupCount?: number;
  evacuationRunning?: boolean;
}): QuitBlockerSnapshot {
  const threadIds = [...params.inProgressThreads.threadIds].sort();
  const terminalThreads = [...params.terminalSessions.threads].sort(
    byQuitTerminal,
  );
  // One entry per THREAD, as the name promises. A thread blocking quit with
  // two shells is two rows in `items`, but repeating its key here would read
  // as a duplicate-key bug in the log line this feeds.
  const terminalThreadKeys = [
    ...new Set(terminalThreads.map((thread) => thread.threadKey)),
  ];
  const actionRuns = params.actionRuns ?? [];
  const automationRuns = params.inProgressThreads.automationRuns ?? [];
  const subAgentThreadKeys = new Set(
    params.inProgressThreads.subAgentThreadKeys ?? [],
  );
  const threadTitles = params.inProgressThreads.threadTitles ?? {};

  const items: QuitBlockerItem[] = [
    // Turns and actions are driven by THIS instance's registry and runtime,
    // so they are always local. Only terminals can be a peer's.
    ...threadIds.map((threadKey) => ({
      kind: "turn" as const,
      ...splitQuitThreadKey(threadKey),
      threadKey,
      ...(threadTitles[threadKey] ? { title: threadTitles[threadKey] } : {}),
      ...(subAgentThreadKeys.has(threadKey) ? { isSubAgent: true } : {}),
    })),
    ...automationRuns.map((run) => ({
      kind: "automation" as const,
      backend: run.backend,
      threadId: run.agentThreadId,
      threadKey: buildThreadIdentityKey(run.backend, run.agentThreadId),
      title: run.automationName?.trim() || "Automation",
      detail: formatAutomationRunStart(run.startedAt),
      startedAt: run.startedAt,
    })),
    ...terminalThreads.map((thread) => ({
      kind: "terminal" as const,
      ...splitQuitThreadKey(thread.threadKey),
      threadKey: thread.threadKey,
      sessionId: thread.sessionId,
      ...(thread.target ? { target: thread.target } : {}),
      // The peer's name is what separates this row from a local shell; the
      // title alone reads as though the work is on this machine.
      ...(thread.instanceLabel ? { detail: thread.instanceLabel } : {}),
    })),
    ...actionRuns.map((run) => ({
      kind: "action" as const,
      backend: run.backend,
      threadId: run.threadId,
      threadKey: buildThreadIdentityKey(
        run.backend as AppServerBackendKind,
        run.threadId,
      ),
      // Name the action up front. A thread title (resolved later) is nicer, but
      // an auto-started action can briefly outrun its own thread's creation, and
      // a row labelled with an empty thread id is worse than useless.
      title: run.actionName,
      detail: run.pid ? `${run.command} · pid ${run.pid}` : run.command,
    })),
  ];

  return {
    count:
      threadIds.length
      + automationRuns.length
      + params.terminalSessions.count
      + actionRuns.length
      + (params.archiveCleanupCount ?? 0)
      + (params.evacuationRunning ? 1 : 0),
    terminalSessionCount: params.terminalSessions.count,
    terminalThreadKeys,
    threadIds,
    actionRunCount: actionRuns.length,
    ...(params.archiveCleanupCount ? { archiveCleanupCount: params.archiveCleanupCount } : {}),
    ...(params.evacuationRunning ? { evacuationRunning: true } : {}),
    automationRunCount: automationRuns.length,
    items,
  };
}

export function formatAutomationRunStart(startedAt: number): string {
  return `Started ${new Date(startedAt).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  })}`;
}

/**
 * Attach thread titles to the blocker rows, bounded by a timeout: a hung
 * optional title source must not be able to wedge shutdown. On timeout or
 * failure the rows keep their thread ids, which still link correctly — they
 * just read worse.
 */
async function withResolvedTitles(
  items: QuitBlockerItem[],
  resolve: QuitManagerDependencies["resolveThreadTitles"],
  log: QuitManagerDependencies["log"],
): Promise<QuitBlockerItem[]> {
  if (!resolve || items.length === 0) {
    return items;
  }
  const unresolvedItems = items.filter((item) => !item.title?.trim());
  if (unresolvedItems.length === 0) {
    return items;
  }
  const byTitleKey = new Map(
    unresolvedItems.map((item) => [quitBlockerTitleKey(item), item]),
  );
  let titles: Map<string, string>;
  try {
    titles = await Promise.race([
      resolve([...byTitleKey.values()]),
      new Promise<Map<string, string>>((_resolve, reject) => {
        setTimeout(
          () => reject(new Error("thread-title resolution timed out")),
          QUIT_TITLE_RESOLVE_TIMEOUT_MS,
        ).unref?.();
      }),
    ]);
  } catch (error) {
    log.warn?.("quit blocker title resolution failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return items;
  }
  return items.map((item) => {
    const title = titles.get(quitBlockerTitleKey(item));
    return title ? { ...item, title } : item;
  });
}

/**
 * Identity of the thread a row points at. A thread key alone is not it: two
 * instances can hold the same `backend:threadId`, and a remote row must never
 * inherit a same-keyed local thread's name.
 */
export function quitBlockerTitleKey(
  item: Pick<QuitBlockerItem, "threadKey" | "target">,
): string {
  return item.target
    ? `${item.target.instanceId}::${item.threadKey}`
    : item.threadKey;
}

type QuitBlockerThreadTitle = {
  title?: string;
  titleSource?: AppServerThreadTitleSource;
};

export type QuitBlockerTitleResolverDependencies = {
  /** Already-observed display metadata for a thread owned by THIS instance. */
  cachedLocalThreadName: (params: {
    backend: AppServerBackendKind;
    threadId: string;
  }) => QuitBlockerThreadTitle | undefined;
  /**
   * What a peer calls one of its threads, out of names ALREADY seen locally.
   * Synchronous by contract: this must not become a peer round trip.
   */
  cachedRemoteThreadName: (params: {
    target: FederationRemoteTarget;
    backend: AppServerBackendKind;
    threadId: string;
  }) => QuitBlockerThreadTitle | undefined;
  /** Locally persisted rows for pinned remote threads (a sqlite read). */
  listRemoteThreadPins: () => Promise<ReadonlyArray<RemoteThreadPin>>;
};

/**
 * Name every blocker row from what this machine already knows, including what
 * it knows about its peers.
 *
 * This is cache-only local plus cache-only remote resolution. The old lookup
 * asked this instance's full thread list, which both delayed quit and could
 * not answer for a peer's thread.
 *
 * Reaching the peer (tier 3) is deliberately NOT done here. A remote thread
 * is a quit blocker because a window on this machine has its terminal open,
 * which means some snapshot named it on the way to the screen — so the name
 * is normally already in hand, and a round trip would re-answer a question we
 * can answer while making shutdown wait on a machine that may be asleep.
 *
 * Two cached sources, both local reads: the remembered names from every peer
 * snapshot this instance has seen, and the pinned rows' persisted summaries
 * (which survive a restart, so a freshly launched app can still name a pinned
 * remote thread before anything has talked to that peer).
 *
 * Neither is a guarantee. A peer's thread that no snapshot has named on this
 * instance — nothing pinned it and no navigation read reached it — still
 * falls back to its thread id, which is the correct outcome: the alternative
 * is blocking shutdown on a peer to learn something cosmetic.
 *
 * Every lookup degrades to "no title" rather than throwing: a row that reads
 * as a thread id still links correctly, and nothing here is worth delaying a
 * quit over.
 */
export async function resolveQuitBlockerThreadTitles(
  items: readonly QuitBlockerItem[],
  dependencies: QuitBlockerTitleResolverDependencies,
): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  const localItems = items.filter((item) => !item.target);
  const remoteItems = items.flatMap((item) =>
    item.target ? [{ item, target: item.target }] : [],
  );

  const resolveLocal = (): void => {
    if (localItems.length === 0) return;
    for (const item of localItems) {
      try {
        record(
          titles,
          item,
          dependencies.cachedLocalThreadName({
            backend: item.backend as AppServerBackendKind,
            threadId: item.threadId,
          }),
        );
      } catch {
        // One unavailable cache entry must not prevent the remaining rows from
        // resolving or delay the quit decision.
      }
    }
  };

  const resolveRemote = async (): Promise<void> => {
    if (remoteItems.length === 0) return;
    const names = remoteItems.map(({ item, target }) => {
      try {
        return dependencies.cachedRemoteThreadName({
          target,
          backend: item.backend as AppServerBackendKind,
          threadId: item.threadId,
        });
      } catch {
        return undefined;
      }
    });
    // One store read for the whole batch, and only when the remembered names
    // left something unnamed — a fresh launch, typically, where no snapshot
    // has reached that peer yet.
    const pins = names.some((name) => !name)
      ? await dependencies
          .listRemoteThreadPins()
          .catch(() => [] as ReadonlyArray<RemoteThreadPin>)
      : [];
    const pinnedByTitleKey = new Map<string, NavigationThreadSummary>();
    for (const pin of pins) {
      if (pin.ref.target.scope !== "remote" || !pin.summary) continue;
      pinnedByTitleKey.set(
        quitBlockerTitleKey({
          threadKey: buildThreadIdentityKey(pin.ref.backend, pin.ref.threadId),
          target: pin.ref.target,
        }),
        pin.summary,
      );
    }
    remoteItems.forEach(({ item }, index) => {
      record(
        titles,
        item,
        names[index] ?? pinnedByTitleKey.get(quitBlockerTitleKey(item)),
      );
    });
  };

  // `resolveLocal` is synchronous and swallows its own failures per row, so
  // there is nothing here to await or to catch. The two write disjoint keys --
  // local rows carry no `target`, and the key includes it -- so order is free.
  resolveLocal();
  await resolveRemote().catch(() => undefined);
  return titles;
}

/** A "fallback" title IS the thread id, so recording it changes nothing but
 *  hides that the name is unknown. */
function record(
  titles: Map<string, string>,
  item: QuitBlockerItem,
  thread: QuitBlockerThreadTitle | undefined,
): void {
  if (!thread || thread.titleSource === "fallback") return;
  const title = thread.title?.trim();
  if (title) {
    titles.set(quitBlockerTitleKey(item), title);
  }
}

/** Split a canonical `buildThreadIdentityKey` back into its parts. Unparseable
 *  keys still render — they just link nowhere useful. */
function splitQuitThreadKey(threadKey: string): {
  backend: string;
  threadId: string;
} {
  const parsed = parseThreadIdentityKey(threadKey);
  return parsed ?? { backend: "", threadId: threadKey };
}

const quitLog = getMainLogger("pwragent:quit");

export function getCurrentQuitBlockers(options?: { includeIdleTerminals?: boolean }): QuitBlockerSnapshot {
  return buildQuitBlockerSnapshot({
    inProgressThreads:
      getDesktopBackendRegistry().getInProgressThreadSnapshotForQuit(),
    terminalSessions: getIntegratedTerminalQuitSnapshot({ includeIdle: options?.includeIdleTerminals }),
    actionRuns: listRunningDetachedCommands(),
    archiveCleanupCount: getDesktopBackendRegistry().getArchiveCleanupCountForQuit(),
    evacuationRunning: isThreadEvacuationRunning(),
  });
}

async function resolveCurrentQuitBlockerTitles(
  items: QuitBlockerItem[],
): Promise<Map<string, string>> {
  return await resolveQuitBlockerThreadTitles(items, {
    cachedLocalThreadName: (params) =>
      getDesktopBackendRegistry().getThreadInfo(params),
    cachedRemoteThreadName: (params) =>
      getDesktopFederationRuntime()
        .remoteThreadSummaries()
        .cachedThreadNameFromPeer(params),
    listRemoteThreadPins: async () =>
      await getDesktopOverlayStore().listRemoteThreadPins(),
  });
}

export async function readQuitBlockerQueueSnapshot(): Promise<
  QuitBlockerQueueSnapshot
> {
  return await buildQuitConfirmationSnapshot(
    getCurrentQuitBlockers(),
    resolveCurrentQuitBlockerTitles,
    quitLog,
  );
}

export const appQuitManager = createQuitManager({
  getFederationPeerCount: () => getDesktopFederationRuntime().connectedShutdownPeerCount(),
  announceShutdown: (deadlineAt) => {
    const shutdown = getDesktopFederationRuntime().shutdown;
    if (deadlineAt === null) shutdown.pause();
    else shutdown.begin(deadlineAt);
  },
  cancelShutdown: () => getDesktopFederationRuntime().shutdown.cancel(),
  commitShutdown: () => getDesktopFederationRuntime().shutdown.exiting(),
  focusPendingConfirmation: () => focusActiveQuitConfirmationDialog(),
  getConfirmationEnabled: () =>
    getDesktopSettingsService().resolveConfirmQuitWithInProgressThreads(),
  getQuitBlockers: getCurrentQuitBlockers,
  getBlockerDiagnostics: () => getDesktopBackendRegistry().getQuitBlockerDiagnostics(),
  quiesceAutomationDispatch: () =>
    getDesktopAutomationService().quiesceDispatch(),
  quietForRestart: async () => {
    await runQuietRestart({
      registry: getDesktopBackendRegistry(),
      terminateActions: terminateAllCodexEnvironmentDetachedCommands,
      log: quitLog,
    });
  },
  resumeAfterCancelledQuietRestart: () => getDesktopBackendRegistry().cancelQuietRestart(true),
  moveWorkOpener: () => getDesktopFederationRuntime().connectedPeerTargets()
    .some((peer) => peer.capabilities.includes("thread_handoff_continuation_v1"))
    ? () => {
        requestOpenEvacuation({ quitWhenDone: true });
      }
    : undefined,
  // Map/store reads only, no peer round trip. Names remembered from peer
  // snapshots keep remote blockers readable without delaying shutdown.
  resolveThreadTitles: resolveCurrentQuitBlockerTitles,
  log: quitLog,
  performQuit: () => {
    app.quit();
  },
});

export async function requestQuit(
  options: RequestQuitOptions,
): Promise<boolean> {
  return await appQuitManager.requestQuit(options);
}
