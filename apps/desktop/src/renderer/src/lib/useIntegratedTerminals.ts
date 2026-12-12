import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import type { IntegratedTerminalRemoteInfo, IntegratedTerminalSessionSummary } from "../../../shared/integrated-terminal";
import type { DesktopApi } from "./desktop-api";

export type IntegratedTerminalPaneRemote = IntegratedTerminalRemoteInfo & { target: FederationRemoteTarget };
export type IntegratedTerminalPane = {
  threadKey: string;
  sessionId: string;
  cwd?: string;
  remote?: IntegratedTerminalPaneRemote;
  name?: string;
  shell?: string;
  status?: "running" | "exited" | "restored";
  exitCode?: number | null;
  pending?: boolean;
  newSession?: boolean;
};
export type PendingTerminalCommand = {
  id: number;
  command: string;
};
type LocalPane = IntegratedTerminalPane & { hidden: boolean };
export type IntegratedTerminalsController = {
  sessions: IntegratedTerminalSessionSummary[];
  liveThreadKeys: ReadonlySet<string>;
  hiddenThreadKeys: ReadonlySet<string>;
  panes: IntegratedTerminalPane[];
  heightByThread: Record<string, number>;
  /** A right-docked terminal's remembered width per thread (window-local,
   *  like the height). Unset until its grip moves. */
  widthByThread: Readonly<Record<string, number>>;
  /** Threads whose terminal takes the column (window-local, not remembered
   *  across launches). Only meaningful while the panel is open. */
  maximizedByThread: Readonly<Record<string, boolean>>;
  selectedByThread: Record<string, string>;
  pendingCommandBySession: Readonly<Record<string, PendingTerminalCommand>>;
  selectTerminal: (threadKey: string, sessionId: string) => void;
  createTerminal: (threadKey: string, cwd?: string, remote?: IntegratedTerminalPaneRemote) => void;
  runInTerminal: (request: {
    threadKey: string;
    command: string;
    cwd?: string;
    remote?: IntegratedTerminalPaneRemote;
  }) => void;
  consumePendingCommand: (sessionId: string, commandId: number) => void;
  renameTerminal: (sessionId: string, name: string) => void;
  isPanelOpen: (threadKey: string) => boolean;
  togglePanel: (threadKey: string, cwd?: string, remote?: IntegratedTerminalPaneRemote) => void;
  openPanel: (threadKey: string, cwd?: string, remote?: IntegratedTerminalPaneRemote) => void;
  closeTerminal: (pane: { threadKey: string; sessionId?: string }) => void;
  handleExit: (threadKey: string) => void;
  setHeight: (threadKey: string, height: number) => void;
  setWidth: (threadKey: string, width: number) => void;
  setMaximized: (threadKey: string, maximized: boolean) => void;
};

/** Main owns lifetime; this App-level mirror owns only window selection/layout.
 * Every pane is keyed by terminal, including before its asynchronous spawn. */
export function useIntegratedTerminals(desktopApi: DesktopApi | undefined): IntegratedTerminalsController {
  const [sessions, setSessions] = useState<IntegratedTerminalSessionSummary[]>([]);
  const [localPanes, setLocalPanes] = useState<Record<string, LocalPane>>({});
  const [heightByThread, setHeightByThread] = useState<Record<string, number>>({});
  const [widthByThread, setWidthByThread] = useState<Readonly<Record<string, number>>>({});
  const [maximizedByThread, setMaximizedByThread] = useState<Readonly<Record<string, boolean>>>({});
  const [selectedByThread, setSelectedByThread] = useState<Record<string, string>>({});
  const [pendingCommandBySession, setPendingCommandBySession] = useState<Record<string, PendingTerminalCommand>>({});
  const nextCommandIdRef = useRef(0);
  const closingSessionIdsRef = useRef<Set<string>>(new Set());
  const localRef = useRef(localPanes);
  localRef.current = localPanes;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const selectedRef = useRef(selectedByThread);
  selectedRef.current = selectedByThread;

  useEffect(() => {
    let cancelled = false;
    let broadcastApplied = false;
    const pruneClosing = (nextSessions: IntegratedTerminalSessionSummary[]) => {
      if (closingSessionIdsRef.current.size === 0) return;
      const present = new Set(nextSessions.map((session) => session.sessionId));
      for (const closingId of closingSessionIdsRef.current) {
        if (!present.has(closingId)) {
          closingSessionIdsRef.current.delete(closingId);
        }
      }
    };
    const unsubscribe = desktopApi?.onIntegratedTerminalSessions?.((event) => {
      broadcastApplied = true;
      pruneClosing(event.sessions);
      setSessions(event.sessions);
    });
    void desktopApi?.listIntegratedTerminals?.().then((next) => {
      if (!cancelled && !broadcastApplied) {
        pruneClosing(next);
        setSessions(next);
      }
    }).catch(() => undefined);
    return () => { cancelled = true; unsubscribe?.(); };
  }, [desktopApi]);

  useEffect(() => {
    const settled = sessions.filter((session) => localRef.current[session.sessionId]);
    if (!settled.length) return;
    for (const session of settled) {
      if (localRef.current[session.sessionId]?.hidden) {
        void desktopApi?.setIntegratedTerminalPanelHidden?.({ sessionId: session.sessionId, hidden: true });
      }
    }
    setLocalPanes((current) => {
      const next = { ...current };
      for (const session of settled) delete next[session.sessionId];
      return next;
    });
  }, [desktopApi, sessions]);

  const panes = useMemo<IntegratedTerminalPane[]>(() => [
    ...sessions.map((session) => ({
      ...session,
      remote: session.remote ? {
        ...session.remote,
        target: { scope: "remote" as const, instanceId: session.remote.instanceId },
      } : undefined,
    })),
    ...Object.values(localPanes).filter((pane) => !sessions.some((session) => session.sessionId === pane.sessionId)),
  ], [sessions, localPanes]);
  const liveThreadKeys = useMemo(() => new Set(sessions
    .filter((session) => !session.status || session.status === "running")
    .map((session) => session.threadKey)), [sessions]);
  const hiddenThreadKeys = useMemo(() => new Set(sessions
    .filter((session) => session.panelHidden && !sessions.some((other) => other.threadKey === session.threadKey && !other.panelHidden))
    .map((session) => session.threadKey)), [sessions]);
  const openThreadKeys = useMemo(() => new Set([
    ...sessions.filter((session) => !session.panelHidden).map((session) => session.threadKey),
    ...Object.values(localPanes).filter((pane) => !pane.hidden).map((pane) => pane.threadKey),
  ]), [sessions, localPanes]);
  const isPanelOpen = useCallback((threadKey: string) => openThreadKeys.has(threadKey), [openThreadKeys]);
  // A terminal that closes, by any path (the toggle, its last tab closing,
  // the panel hiding itself), ends its maximize and reopens at its own
  // height. Only an open-to-closed change counts: Maximize Terminal on a
  // closed panel sets maximize before the panel has opened.
  const previousOpenRef = useRef<ReadonlySet<string>>(openThreadKeys);
  useEffect(() => {
    const previous = previousOpenRef.current;
    previousOpenRef.current = openThreadKeys;
    setMaximizedByThread((current) => {
      const closed = Object.keys(current).filter((key) => previous.has(key) && !openThreadKeys.has(key));
      if (closed.length === 0) return current;
      const next = { ...current };
      for (const key of closed) delete next[key];
      return next;
    });
  }, [openThreadKeys]);

  const selectTerminal = useCallback((threadKey: string, sessionId: string) => {
    selectedRef.current = { ...selectedRef.current, [threadKey]: sessionId };
    setSelectedByThread((current) => ({ ...current, [threadKey]: sessionId }));
  }, []);
  const createTerminal = useCallback((threadKey: string, cwd?: string, remote?: IntegratedTerminalPaneRemote, newSession = true): string => {
    const sessionId = crypto.randomUUID();
    const nextPane: LocalPane = {
      threadKey, sessionId, cwd, remote, hidden: false, pending: true, newSession,
    };
    localRef.current = { ...localRef.current, [sessionId]: nextPane };
    setLocalPanes((current) => ({ ...current, [sessionId]: nextPane }));
    selectTerminal(threadKey, sessionId);
    return sessionId;
  }, [selectTerminal]);
  const setHidden = useCallback((threadKey: string, hidden: boolean, cwd?: string, remote?: IntegratedTerminalPaneRemote) => {
    const currentSessions = sessionsRef.current.filter(
      (session) => !closingSessionIdsRef.current.has(session.sessionId),
    );
    const currentLocal = localRef.current;
    const group = currentSessions.filter((session) => session.threadKey === threadKey && session.remote?.instanceId === remote?.instanceId);
    const pending = Object.values(currentLocal).filter((pane) => pane.threadKey === threadKey && pane.remote?.instanceId === remote?.instanceId);
    if (!group.length && !pending.length) {
      if (!hidden) createTerminal(threadKey, cwd, remote, false);
      return;
    }
    for (const session of group) void desktopApi?.setIntegratedTerminalPanelHidden?.({ sessionId: session.sessionId, hidden });
    if (pending.length > 0) {
      const updated = { ...currentLocal };
      for (const pane of pending) updated[pane.sessionId] = { ...pane, hidden };
      localRef.current = updated;
    }
    setLocalPanes((current) => {
      const next = { ...current };
      for (const pane of pending) next[pane.sessionId] = { ...pane, hidden };
      return next;
    });
  }, [desktopApi, createTerminal]);
  const runInTerminal = useCallback((request: {
    threadKey: string;
    command: string;
    cwd?: string;
    remote?: IntegratedTerminalPaneRemote;
  }) => {
    const { threadKey, command, cwd, remote } = request;
    if (!command.trim()) return;
    const remoteInstanceId = remote?.instanceId;
    const currentSessions = sessionsRef.current.filter(
      (session) => !closingSessionIdsRef.current.has(session.sessionId),
    );
    const currentLocal = localRef.current;
    const currentPanes: IntegratedTerminalPane[] = [
      ...currentSessions.map((session) => ({
        ...session,
        remote: session.remote ? {
          ...session.remote,
          target: { scope: "remote" as const, instanceId: session.remote.instanceId },
        } : undefined,
      })),
      ...Object.values(currentLocal).filter(
        (pane) => !currentSessions.some((session) => session.sessionId === pane.sessionId),
      ),
    ];
    const groupPanes = currentPanes.filter((pane) =>
      pane.threadKey === threadKey && pane.remote?.instanceId === remoteInstanceId);
    const runningPanes = groupPanes.filter((pane) =>
      pane.pending || !pane.status || pane.status === "running");
    const selectedId = selectedRef.current[threadKey];
    const targetPane = runningPanes.find((pane) => pane.sessionId === selectedId)
      ?? runningPanes.at(-1);
    const commandId = ++nextCommandIdRef.current;
    if (targetPane) {
      selectTerminal(threadKey, targetPane.sessionId);
      setHidden(threadKey, false, cwd, remote);
      setPendingCommandBySession((current) => ({
        ...current,
        [targetPane.sessionId]: { id: commandId, command },
      }));
      return;
    }
    if (groupPanes.length > 0) {
      setHidden(threadKey, false, cwd, remote);
    }
    const sessionId = createTerminal(threadKey, cwd, remote, groupPanes.length > 0);
    setPendingCommandBySession((current) => ({
      ...current,
      [sessionId]: { id: commandId, command },
    }));
  }, [selectTerminal, setHidden, createTerminal]);
  const consumePendingCommand = useCallback((sessionId: string, commandId: number) => {
    setPendingCommandBySession((current) => {
      if (current[sessionId]?.id !== commandId) return current;
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
  }, []);
  const togglePanel = useCallback((threadKey: string, cwd?: string, remote?: IntegratedTerminalPaneRemote) => {
    setHidden(threadKey, isPanelOpen(threadKey), cwd, remote);
  }, [isPanelOpen, setHidden]);
  const openPanel = useCallback((threadKey: string, cwd?: string, remote?: IntegratedTerminalPaneRemote) => {
    setHidden(threadKey, false, cwd, remote);
  }, [setHidden]);
  const closeTerminal = useCallback((pane: { threadKey: string; sessionId?: string }) => {
    if (!pane.sessionId) return;
    const sessionId = pane.sessionId;
    closingSessionIdsRef.current.add(sessionId);
    if (sessionId in localRef.current) {
      const updated = { ...localRef.current };
      delete updated[sessionId];
      localRef.current = updated;
    }
    setLocalPanes((current) => {
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
    setPendingCommandBySession((current) => {
      if (!(sessionId in current)) return current;
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
    void Promise.resolve(desktopApi?.closeIntegratedTerminal?.({ sessionId })).catch(() => {
      closingSessionIdsRef.current.delete(sessionId);
    });
  }, [desktopApi]);
  const renameTerminal = useCallback((sessionId: string, name: string) => {
    void desktopApi?.renameIntegratedTerminal?.({ sessionId, name });
  }, [desktopApi]);
  const setHeight = useCallback((threadKey: string, height: number) => {
    setHeightByThread((current) => ({ ...current, [threadKey]: height }));
  }, []);
  const setWidth = useCallback((threadKey: string, width: number) => {
    setWidthByThread((current) => current[threadKey] === width ? current : { ...current, [threadKey]: width });
  }, []);
  const setMaximized = useCallback((threadKey: string, maximized: boolean) => {
    setMaximizedByThread((current) => {
      if (Boolean(current[threadKey]) === maximized) return current;
      const next = { ...current };
      if (maximized) next[threadKey] = true;
      else delete next[threadKey];
      return next;
    });
  }, []);
  useEffect(() => desktopApi?.onIntegratedTerminalReveal?.((event) => {
    if (!sessions.some((session) => session.sessionId === event.sessionId)) return;
    selectTerminal(event.threadKey, event.sessionId);
    void desktopApi?.setIntegratedTerminalPanelHidden?.({ sessionId: event.sessionId, hidden: false });
  }), [desktopApi, sessions, selectTerminal]);

  return {
    sessions, liveThreadKeys, hiddenThreadKeys, panes, heightByThread, widthByThread, maximizedByThread,
    selectedByThread, pendingCommandBySession, selectTerminal, createTerminal,
    runInTerminal, consumePendingCommand, renameTerminal,
    isPanelOpen, togglePanel, openPanel, closeTerminal,
    // Natural exit remains a tab containing its last screen.
    handleExit: () => undefined,
    setHeight,
    setWidth,
    setMaximized,
  };
}
