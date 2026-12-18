import type {
  IntegratedTerminalErrorEvent,
  IntegratedTerminalExitEvent,
  IntegratedTerminalOutputEvent,
  IntegratedTerminalSessionSummary,
  IntegratedTerminalSessionsEvent,
} from "../src/shared/integrated-terminal";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";

function eventChannel<T>() {
  const listeners = new Set<(event: T) => void>();
  return {
    subscribe: (listener: (event: T) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    emit: (event: T) => {
      for (const listener of listeners) listener(event);
    },
  };
}

/** An in-memory stand-in for the integrated-terminal IPC bridge: records the
 *  PTY size (rows and columns) each resize asks for and emits session, output, exit and
 *  error events on demand. Shared by the terminal layout fixtures. */
export function makeTerminalBridge() {
  const sessions = new Map<string, IntegratedTerminalSessionSummary>();
  const ptyRows = new Map<string, number>();
  const ptyCols = new Map<string, number>();
  const sessionEvents = eventChannel<IntegratedTerminalSessionsEvent>();
  const output = eventChannel<IntegratedTerminalOutputEvent>();
  const exit = eventChannel<IntegratedTerminalExitEvent>();
  const error = eventChannel<IntegratedTerminalErrorEvent>();
  const publishSessions = () => sessionEvents.emit({ sessions: [...sessions.values()] });
  const api = {
    platform: "linux",
    createIntegratedTerminal: async ({ sessionId, rows, cols, threadKey }) => {
      if (!sessionId) throw new Error("The terminal panel must address a session");
      const existing = sessions.get(sessionId);
      if (existing) return existing;
      const session = {
        sessionId, threadKey, cwd: "/example/project", shell: "/bin/zsh",
        panelHidden: false, createdAt: sessions.size, status: "running",
      } as const;
      sessions.set(sessionId, session);
      ptyRows.set(sessionId, rows);
      ptyCols.set(sessionId, cols);
      publishSessions();
      return { ...session, buffer: "fixture-ready" };
    },
    resizeIntegratedTerminal: async ({ sessionId, rows, cols }) => {
      ptyRows.set(sessionId, rows);
      ptyCols.set(sessionId, cols);
    },
    setIntegratedTerminalPanelHidden: async ({ sessionId, hidden }) => {
      const session = sessions.get(sessionId);
      if (!session) return;
      sessions.set(sessionId, { ...session, panelHidden: hidden });
      publishSessions();
    },
    onIntegratedTerminalSessions: sessionEvents.subscribe,
    onIntegratedTerminalOutput: output.subscribe,
    onIntegratedTerminalExit: exit.subscribe,
    onIntegratedTerminalError: error.subscribe,
  } satisfies Pick<DesktopApi,
    | "platform"
    | "createIntegratedTerminal"
    | "resizeIntegratedTerminal"
    | "setIntegratedTerminalPanelHidden"
    | "onIntegratedTerminalSessions"
    | "onIntegratedTerminalOutput"
    | "onIntegratedTerminalExit"
    | "onIntegratedTerminalError"
  >;

  return {
    api: api as DesktopApi,
    ptyRows,
    ptyCols,
    write: (sessionId: string, data: string) => output.emit({ sessionId, data }),
    fail: (sessionId: string) => error.emit({ sessionId, message: "Fixture terminal IPC error" }),
    end: (sessionId: string) => {
      const session = sessions.get(sessionId);
      if (!session) throw new Error("Cannot exit an unattached session");
      sessions.set(sessionId, { ...session, status: "exited", exitCode: 1 });
      exit.emit({ sessionId, exitCode: 1, signal: null });
      publishSessions();
    },
  };
}
