import { createHash } from "node:crypto";
import type { TerminalOutputSource } from "../../terminal/terminal-output-reader";
import { createTerminalHistoryStore } from "../../terminal/terminal-history";
import { app, BrowserWindow, ipcMain, Menu, type WebContents } from "electron";
import {
  INTEGRATED_TERMINAL_RENAME_CHANNEL,
  INTEGRATED_TERMINAL_CLOSE_CHANNEL,
  INTEGRATED_TERMINAL_CONTEXT_MENU_CHANNEL,
  INTEGRATED_TERMINAL_CREATE_CHANNEL,
  INTEGRATED_TERMINAL_LIST_CHANNEL,
  INTEGRATED_TERMINAL_RESIZE_CHANNEL,
  INTEGRATED_TERMINAL_REVEAL_CHANNEL,
  INTEGRATED_TERMINAL_SESSIONS_CHANNEL,
  INTEGRATED_TERMINAL_SET_PANEL_HIDDEN_CHANNEL,
  INTEGRATED_TERMINAL_WRITE_CHANNEL,
} from "../../../shared/ipc";
import type {
  IntegratedTerminalRenameRequest,
  IntegratedTerminalCloseRequest,
  IntegratedTerminalContextMenuRequest,
  IntegratedTerminalCreateRequest,
  IntegratedTerminalCreateResponse,
  IntegratedTerminalResizeRequest,
  IntegratedTerminalSessionSummary,
  IntegratedTerminalSetPanelHiddenRequest,
  IntegratedTerminalWriteRequest,
} from "../../../shared/integrated-terminal";
import { isRemoteFederationTarget } from "@pwragent/shared/contracts/federation";
import {
  byQuitTerminal,
  IntegratedTerminalService,
} from "../../terminal/integrated-terminal-service";
import type { IntegratedTerminalQuitSnapshot } from "../../terminal/integrated-terminal-service";
import { buildIntegratedTerminalContextMenuTemplate } from "../terminal/integrated-terminal-context-menu";
import { registerWorktreeTerminalOwner } from "../../terminal/worktree-terminals";
import { isFederationWindowWebContents } from "../window";
import { subscribersForChannel } from "../window-channels";
import {
  FederationTerminalBridge,
  sortSessionsByCreatedAt,
} from "./federation-terminal";

let service: IntegratedTerminalService | undefined;
let federationBridge: FederationTerminalBridge | undefined;
let serviceDisposalPromise: Promise<void> | undefined;
let releaseWorktreeTerminalOwner: (() => void) | undefined;

/** Read-only owner adapter; it never needs a renderer or creates a terminal. */
export function integratedTerminalOutputSource(
  ownerInstanceId: () => string,
): TerminalOutputSource {
  return {
    ownerInstanceId,
    list: async (context) =>
      (await service?.listForOwnerThread(`${context.backend}:${context.threadId}`)) ?? [],
    replay: (context, terminalId) =>
      service?.outputForThread(`${context.backend}:${context.threadId}`, terminalId),
    snapshot: async (context, terminalId) =>
      await service?.snapshotForThread(`${context.backend}:${context.threadId}`, terminalId),
  };
}

declare global {
  var __PWRAGENT_E2E_GET_INTEGRATED_TERMINAL_QUIT_SNAPSHOT__:
    | (() => IntegratedTerminalQuitSnapshot)
    | undefined;
}

function broadcastSessions(
  sessions: IntegratedTerminalSessionSummary[],
): void {
  for (const webContents of subscribersForChannel(
    INTEGRATED_TERMINAL_SESSIONS_CHANNEL,
  )) {
    // A federation window mirrors REMOTE sessions (its bridge sends those
    // directly); the local PTY list would let this machine's shells leak
    // into a window branded as the peer.
    if (isFederationWindowWebContents(webContents)) continue;
    // The renderer replaces its whole list per event, so a main window
    // hosting remote-pinned threads' terminals must see both kinds.
    webContents.send(INTEGRATED_TERMINAL_SESSIONS_CHANNEL, {
      sessions: sortSessionsByCreatedAt([
        ...sessions,
        ...(federationBridge?.listSessions(webContents) ?? []),
      ]),
    });
  }
}

export function registerIntegratedTerminalIpcHandlers(): void {
  ipcMain.removeHandler(INTEGRATED_TERMINAL_CONTEXT_MENU_CHANNEL);
  ipcMain.handle(
    INTEGRATED_TERMINAL_CONTEXT_MENU_CHANNEL,
    (event, request: IntegratedTerminalContextMenuRequest): void => {
      if (!request || !Number.isFinite(request.x) || !Number.isFinite(request.y)
        || typeof request.canCopy !== "boolean") {
        throw new Error("Invalid terminal context menu request.");
      }
      const window = BrowserWindow.fromWebContents(event.sender);
      if (!window || window.isDestroyed()) return;
      Menu.buildFromTemplate(buildIntegratedTerminalContextMenuTemplate(
        process.platform,
        request.canCopy,
      )).popup({ window, x: Math.round(request.x), y: Math.round(request.y) });
    },
  );
  if (!service) {
    service = new IntegratedTerminalService({
      onSessionsChanged: broadcastSessions,
      historyStore: createTerminalHistoryStore(
        createHash("sha256").update(process.env.PWRAGENT_INSTANCE_ROOT || "default").digest("hex")),
    });
    serviceDisposalPromise = undefined;
    releaseWorktreeTerminalOwner = registerWorktreeTerminalOwner(service);
  }
  federationBridge ??= new FederationTerminalBridge({
    localSessionsFor: () => service?.listSessions() ?? [],
  });
  if (process.env.PWRAGENT_E2E === "1" && !app.isPackaged) {
    globalThis.__PWRAGENT_E2E_GET_INTEGRATED_TERMINAL_QUIT_SNAPSHOT__ =
      getIntegratedTerminalQuitSnapshot;
  }

  ipcMain.removeHandler(INTEGRATED_TERMINAL_RENAME_CHANNEL);
  ipcMain.handle(INTEGRATED_TERMINAL_RENAME_CHANNEL, (event, request: IntegratedTerminalRenameRequest) => {
    if (typeof request?.sessionId !== "string" || typeof request.name !== "string") throw new Error("Invalid terminal name.");
    if (isFederationWindowWebContents(event.sender) || federationBridge?.hasSession(event.sender, request.sessionId)) {
      federationBridge?.rename(request.sessionId, request.name, event.sender);
    } else service?.rename(request.sessionId, request.name);
  });

  ipcMain.removeHandler(INTEGRATED_TERMINAL_CREATE_CHANNEL);
  ipcMain.handle(
    INTEGRATED_TERMINAL_CREATE_CHANNEL,
    async (
      event,
      request: IntegratedTerminalCreateRequest,
    ): Promise<IntegratedTerminalCreateResponse> => {
      // A federation window NEVER falls through to a local spawn: the bridge
      // routes to the owning instance and throws when the remote target or
      // capability is missing. A main window routes remotely per request —
      // a remote-pinned thread's terminal names its owning instance.
      if (
        isFederationWindowWebContents(event.sender)
        || (request.federationTarget !== undefined
          && isRemoteFederationTarget(request.federationTarget))
      ) {
        return await federationBridge!.createOrAttach(request, event.sender);
      }
      return await service!.createOrAttach(request, event.sender);
    },
  );

  ipcMain.removeHandler(INTEGRATED_TERMINAL_WRITE_CHANNEL);
  ipcMain.handle(
    INTEGRATED_TERMINAL_WRITE_CHANNEL,
    (event, request: IntegratedTerminalWriteRequest): void => {
      if (
        isFederationWindowWebContents(event.sender)
        || federationBridge?.hasSession(event.sender, request.sessionId)
      ) {
        federationBridge?.write(request, event.sender);
        return;
      }
      service?.write(request);
    },
  );

  ipcMain.removeHandler(INTEGRATED_TERMINAL_RESIZE_CHANNEL);
  ipcMain.handle(
    INTEGRATED_TERMINAL_RESIZE_CHANNEL,
    (event, request: IntegratedTerminalResizeRequest): void => {
      if (
        isFederationWindowWebContents(event.sender)
        || federationBridge?.hasSession(event.sender, request.sessionId)
      ) {
        federationBridge?.resize(request, event.sender);
        return;
      }
      service?.resize(request);
    },
  );

  ipcMain.removeHandler(INTEGRATED_TERMINAL_CLOSE_CHANNEL);
  ipcMain.handle(
    INTEGRATED_TERMINAL_CLOSE_CHANNEL,
    (event, request: IntegratedTerminalCloseRequest): void => {
      if (
        isFederationWindowWebContents(event.sender)
        || (request.sessionId
          && federationBridge?.hasSession(event.sender, request.sessionId))
        || (request.threadKey
          && federationBridge?.hasThreadSession(event.sender, request.threadKey))
      ) {
        federationBridge?.close(request, event.sender);
        return;
      }
      service?.close(request);
    },
  );

  ipcMain.removeHandler(INTEGRATED_TERMINAL_LIST_CHANNEL);
  ipcMain.handle(
    INTEGRATED_TERMINAL_LIST_CHANNEL,
    (event): IntegratedTerminalSessionSummary[] => {
      if (isFederationWindowWebContents(event.sender)) {
        return federationBridge?.listSessions(event.sender) ?? [];
      }
      return sortSessionsByCreatedAt([
        ...(service?.listSessions() ?? []),
        ...(federationBridge?.listSessions(event.sender) ?? []),
      ]);
    },
  );

  ipcMain.removeHandler(INTEGRATED_TERMINAL_SET_PANEL_HIDDEN_CHANNEL);
  ipcMain.handle(
    INTEGRATED_TERMINAL_SET_PANEL_HIDDEN_CHANNEL,
    (event, request: IntegratedTerminalSetPanelHiddenRequest): void => {
      if (
        isFederationWindowWebContents(event.sender)
        || federationBridge?.hasSession(event.sender, request.sessionId)
      ) {
        federationBridge?.setPanelHidden(request, event.sender);
        return;
      }
      service?.setPanelHidden(request);
    },
  );
}

export function disposeIntegratedTerminalIpcHandlers(): Promise<void> {
  ipcMain.removeHandler(INTEGRATED_TERMINAL_CONTEXT_MENU_CHANNEL);
  ipcMain.removeHandler(INTEGRATED_TERMINAL_CREATE_CHANNEL);
  ipcMain.removeHandler(INTEGRATED_TERMINAL_WRITE_CHANNEL);
  ipcMain.removeHandler(INTEGRATED_TERMINAL_RESIZE_CHANNEL);
  ipcMain.removeHandler(INTEGRATED_TERMINAL_CLOSE_CHANNEL);
  ipcMain.removeHandler(INTEGRATED_TERMINAL_LIST_CHANNEL);
  ipcMain.removeHandler(INTEGRATED_TERMINAL_SET_PANEL_HIDDEN_CHANNEL);
  serviceDisposalPromise ??= service?.dispose() ?? Promise.resolve();
  releaseWorktreeTerminalOwner?.();
  releaseWorktreeTerminalOwner = undefined;
  service = undefined;
  // Drops the viewer-side registry without sending pty.close for each
  // session: this runs at app shutdown, where the federation runtime is
  // tearing down anyway and the owner's disconnect reap ends the shells.
  federationBridge?.dispose();
  federationBridge = undefined;
  delete globalThis.__PWRAGENT_E2E_GET_INTEGRATED_TERMINAL_QUIT_SNAPSHOT__;
  return serviceDisposalPromise;
}

export function getIntegratedTerminalQuitSnapshot(options?: { includeIdle?: boolean }): IntegratedTerminalQuitSnapshot {
  const local: IntegratedTerminalQuitSnapshot = service?.getQuitSnapshot(options) ?? {
    count: 0,
    sessionIds: [],
    threads: [],
  };
  // Quitting closes remote sessions too (the bridge ends them when the
  // window dies), so they belong in the blocker — otherwise a shell running
  // a long command on another machine dies without the prompt its local
  // equivalent would get. They cannot be foreground-filtered like local
  // sessions: the process lives on the owner.
  const remote = federationBridge?.quitSnapshotSessions(options) ?? [];
  if (remote.length === 0) {
    return local;
  }
  return {
    count: local.count + remote.length,
    sessionIds: [
      ...local.sessionIds,
      ...remote.map((session) => session.sessionId),
    ].sort(),
    threads: [
      ...local.threads,
      ...remote.map((session) => ({
        sessionId: session.sessionId,
        threadKey: session.threadKey,
        target: session.target,
        ...(session.instanceLabel
          ? { instanceLabel: session.instanceLabel }
          : {}),
      })),
    ].sort(byQuitTerminal),
  };
}

export type IntegratedTerminalRevealResult = {
  revealed: boolean;
  /**
   * A window hosting the revealed session. Callers that follow a reveal with
   * a thread navigation use it so the request lands in a window that actually
   * has the thread. Absent for local sessions, where the reveal is broadcast
   * and no one window owns the thread.
   */
  owner?: WebContents;
};

/**
 * Ask the renderers hosting a thread's shell to open its terminal panel. Used
 * by the quit dialog's "running work" links: clicking a terminal row should
 * land you on the thread with the shell already on screen, whatever the
 * panel's remembered hidden state was.
 *
 * No session, no reveal. The quit dialog renders a snapshot taken when the
 * prompt opened and can sit there indefinitely once the countdown is cancelled,
 * so a listed shell may well have exited by the time the row is clicked.
 * Broadcasting anyway made the renderer open a panel for a thread with no
 * session, which spawned a brand-new login shell in the home directory — a
 * fresh quit blocker, conjured by trying to look at one.
 */
export function revealIntegratedTerminal(
  sessionId: string,
  options: { instanceId?: string } = {},
): IntegratedTerminalRevealResult {
  // A caller naming an instance means a peer's shell, and the local registry
  // can only answer for this machine — checking it first would reveal a local
  // terminal that happens to share the id.
  const local = options.instanceId
    ? undefined
    : service?.revealSession(sessionId);
  if (local) {
    // A local session is hosted by local windows showing the thread; never
    // send local terminal reveals to a remote federation viewer window.
    for (const webContents of subscribersForChannel(
      INTEGRATED_TERMINAL_REVEAL_CHANNEL,
    )) {
      if (webContents.isDestroyed() || isFederationWindowWebContents(webContents)) continue;
      webContents.send(INTEGRATED_TERMINAL_REVEAL_CHANNEL, {
        sessionId,
        threadKey: local.threadKey,
      });
    }
    return { revealed: true };
  }
  // A remote session belongs to the window that opened it — a federation
  // window, or a main window showing a pinned remote thread. Telling every
  // window to open a terminal panel for it would ask windows that do not have
  // the thread to do something they cannot.
  const remote = federationBridge?.revealSession(sessionId, options.instanceId);
  if (!remote) {
    return { revealed: false };
  }
  remote.owner.send(INTEGRATED_TERMINAL_REVEAL_CHANNEL, {
    sessionId,
    threadKey: remote.threadKey,
  });
  return { revealed: true, owner: remote.owner };
}
