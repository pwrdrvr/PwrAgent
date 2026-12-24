import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebContents } from "electron";
import type { IntegratedTerminalSessionSummary } from "../../shared/integrated-terminal";
import type { FederationPtyOpenResponse } from "../federation/federation-pty-service";
import {
  INTEGRATED_TERMINAL_CLOSE_CHANNEL,
  INTEGRATED_TERMINAL_CREATE_CHANNEL,
  INTEGRATED_TERMINAL_LIST_CHANNEL,
  INTEGRATED_TERMINAL_ERROR_CHANNEL,
  INTEGRATED_TERMINAL_OUTPUT_CHANNEL,
  INTEGRATED_TERMINAL_RESIZE_CHANNEL,
  INTEGRATED_TERMINAL_REVEAL_CHANNEL,
  INTEGRATED_TERMINAL_SESSIONS_CHANNEL,
  INTEGRATED_TERMINAL_SET_PANEL_HIDDEN_CHANNEL,
  INTEGRATED_TERMINAL_WRITE_CHANNEL,
} from "../../shared/ipc";

const mocks = vi.hoisted(() => {
  const handlers = new Map<
    string,
    (...args: unknown[]) => unknown | Promise<unknown>
  >();
  return {
    handlers,
    localCreateOrAttach: vi.fn(async () => ({
      sessionId: "local-session",
      threadKey: "codex:local-thread",
      cwd: "/local",
      shell: "/bin/zsh",
    })),
    localWrite: vi.fn(),
    localClose: vi.fn(),
    localSetPanelHidden: vi.fn(),
    localRevealSession: vi.fn(
      (): { threadKey: string } | undefined => undefined,
    ),
    federationWindowIds: new Set<number>(),
    federationTargets: new Map<number, { scope: "remote"; instanceId: string }>(),
    connectedPeers: [
      {
        target: { scope: "remote" as const, instanceId: "peer-a" },
        label: "Peer Mac",
        capabilities: ["remote_pty"] as string[],
      },
    ],
    localQuitSnapshot: {
      count: 0,
      sessionIds: [] as string[],
      threads: [] as Array<{ sessionId: string; threadKey: string }>,
    },
    channelSubscribers: [] as Array<{ id: number; send: (...args: unknown[]) => void }>,
    localSessionsChanged: undefined as
      | ((sessions: unknown[]) => void)
      | undefined,
    // `foregroundCommand` is declared but not returned by default: that is
    // the owner-predates-`pty.state` case, which must keep blocking quit.
    remotePtyOpen: vi.fn(
      async (): Promise<{
        sessionId: string;
        cwd: string;
        shell: string;
        foregroundCommand?: boolean;
      }> => ({
        sessionId: "remote-session",
        cwd: "/owner/worktree",
        shell: "/bin/zsh",
      }),
    ),
    remotePtyInput: vi.fn(async () => undefined),
    remotePtyList: vi.fn(async (): Promise<IntegratedTerminalSessionSummary[]> => []),
    remotePtySnapshot: vi.fn(async (_request: { sessionId: string }): Promise<FederationPtyOpenResponse> => {
      throw new Error("Unknown method: pty.snapshot");
    }),
    remotePtyFailure: undefined as Error | undefined,
    // Shared rather than built per `remotePty()` call, so a test can count
    // the requests that actually reached the wire.
    remotePtyResize: vi.fn(
      async (_params: { sessionId: string; cols: number; rows: number }) =>
        undefined,
    ),
    remotePtyAck: vi.fn(async () => undefined),
    // Typed params so an assertion can read back WHICH session was closed,
    // not just that something was.
    remotePtyClose: vi.fn(
      async (_params: { sessionId: string }) => undefined,
    ),
    remotePtyEventListener: undefined as
      | ((event: {
          kind: string;
          peerId: string;
          params: Record<string, unknown>;
          reattached?: true;
        }) => void)
      | undefined,
  };
});

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn(
      (channel: string, handler: (...args: unknown[]) => unknown) => {
        mocks.handlers.set(channel, handler);
      },
    ),
    removeHandler: vi.fn((channel: string) => {
      mocks.handlers.delete(channel);
    }),
  },
}));

vi.mock("../terminal/integrated-terminal-service", async (importOriginal) => ({
  // byThreadKey is a pure comparator the merge under test uses; only the
  // service itself needs faking.
  ...(await importOriginal<
    typeof import("../terminal/integrated-terminal-service")
  >()),
  IntegratedTerminalService: class {
    constructor(options: { onSessionsChanged: (sessions: unknown[]) => void }) {
      mocks.localSessionsChanged = options.onSessionsChanged;
    }
    createOrAttach = mocks.localCreateOrAttach;
    write = mocks.localWrite;
    resize = vi.fn();
    close = mocks.localClose;
    listSessions = vi.fn(() => []);
    setPanelHidden = mocks.localSetPanelHidden;
    revealSession = mocks.localRevealSession;
    getQuitSnapshot = () => mocks.localQuitSnapshot;
    dispose = vi.fn();
  },
}));

vi.mock("../shell/window", () => ({
  isFederationWindowWebContents: (webContents: { id: number } | undefined) =>
    webContents ? mocks.federationWindowIds.has(webContents.id) : false,
  federationWindowTargetForWebContents: (
    webContents: { id: number } | undefined,
  ) => (webContents ? mocks.federationTargets.get(webContents.id) : undefined),
}));

vi.mock("../shell/window-channels", () => ({
  subscribersForChannel: () => mocks.channelSubscribers,
}));

vi.mock("../federation/federation-runtime", () => ({
  getDesktopFederationRuntime: () => ({
    remotePty: () => {
      if (mocks.remotePtyFailure) throw mocks.remotePtyFailure;
      return {
        open: mocks.remotePtyOpen,
        list: mocks.remotePtyList,
        snapshot: mocks.remotePtySnapshot,
        input: mocks.remotePtyInput,
        resize: mocks.remotePtyResize,
        ack: mocks.remotePtyAck,
        close: mocks.remotePtyClose,
      };
    },
    connectedPeerTargets: () => mocks.connectedPeers,
    peerErrorLabel: () => "Studio",
    celestialIconFor: (instanceId: string) =>
      instanceId === "peer-a" ? ("moon" as const) : undefined,
    onRemotePtyEvent: (
      listener: (event: {
        kind: string;
        peerId: string;
        params: Record<string, unknown>;
      }) => void,
    ) => {
      mocks.remotePtyEventListener = listener;
      return () => undefined;
    },
  }),
}));

import {
  disposeIntegratedTerminalIpcHandlers,
  getIntegratedTerminalQuitSnapshot,
  registerIntegratedTerminalIpcHandlers,
  revealIntegratedTerminal,
} from "../shell/ipc/integrated-terminal";

function fakeWebContents(id: number): WebContents {
  return {
    id,
    isDestroyed: () => false,
    once: vi.fn(),
    send: vi.fn(),
  } as unknown as WebContents;
}

async function invoke(channel: string, sender: WebContents, request?: unknown) {
  const handler = mocks.handlers.get(channel);
  if (!handler) throw new Error(`No handler registered for ${channel}`);
  return await handler({ sender }, request);
}

function resetIpcHarness() {
  vi.clearAllMocks();
  mocks.federationWindowIds.clear();
  mocks.federationTargets.clear();
  mocks.remotePtyEventListener = undefined;
  mocks.remotePtyFailure = undefined;
  mocks.remotePtyList.mockReset().mockResolvedValue([]);
  mocks.remotePtySnapshot.mockReset().mockRejectedValue(new Error("Unknown method: pty.snapshot"));
  mocks.connectedPeers = [
    {
      target: { scope: "remote" as const, instanceId: "peer-a" },
      label: "Peer Mac",
      capabilities: ["remote_pty"],
    },
  ];
  mocks.localQuitSnapshot = { count: 0, sessionIds: [], threads: [] };
  mocks.localRevealSession.mockReturnValue(undefined);
  mocks.channelSubscribers = [];
  mocks.localSessionsChanged = undefined;
  disposeIntegratedTerminalIpcHandlers();
  registerIntegratedTerminalIpcHandlers();
}

describe("integrated terminal IPC federation branch", () => {
  beforeEach(() => {
    resetIpcHarness();
  });

  it("reattaches to an older owner using buffered output without spawning another shell", async () => {
    const sender = fakeWebContents(7);
    mocks.federationWindowIds.add(7);
    mocks.federationTargets.set(7, { scope: "remote", instanceId: "peer-a" });
    mocks.remotePtyList.mockRejectedValue(Object.assign(new Error("No federation handler registered for pty.list"), { code: "method_not_found" }));
    mocks.remotePtySnapshot.mockRejectedValue(Object.assign(new Error("No federation handler registered for pty.snapshot"), { code: "method_not_found" }));
    const request = { sessionId: "legacy-viewer", threadKey: "codex:remote-thread", cols: 80, rows: 24 };
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, request);
    mocks.remotePtyEventListener?.({ kind: "output", peerId: "peer-a", params: {
      sessionId: "remote-session", seq: 1, dataBase64: Buffer.from("legacy output").toString("base64"),
    } });
    expect(await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, { ...request, attachOnly: true }))
      .toMatchObject({ sessionId: "legacy-viewer", buffer: "legacy output", bufferSeq: 1 });
    expect(mocks.remotePtyOpen).toHaveBeenCalledTimes(1);
    mocks.remotePtyEventListener?.({ kind: "output", peerId: "peer-a", params: {
      sessionId: "remote-session", seq: 2, dataBase64: Buffer.from("continued").toString("base64"),
    } });
    expect(sender.send).toHaveBeenCalledWith(INTEGRATED_TERMINAL_OUTPUT_CHANNEL,
      expect.objectContaining({ sessionId: "legacy-viewer", seq: 2, data: "continued" }));
    mocks.remotePtySnapshot.mockRejectedValue(new Error("remote_pty permission denied"));
    await expect(invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, request)).rejects.toThrow("permission denied");
    mocks.remotePtySnapshot.mockRejectedValue(new Error("Peer disconnected"));
    await expect(invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, request)).rejects.toThrow("disconnected");
    mocks.remotePtySnapshot.mockRejectedValue(new Error("Remote method failed: terminal session not found"));
    await expect(invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, request)).rejects.toThrow("session not found");
    expect(mocks.remotePtyOpen).toHaveBeenCalledTimes(1);
  });

  it("recovers every terminal into separate attachments in two windows", async () => {
    const summaries = [1, 2, 3].map((id): IntegratedTerminalSessionSummary => ({
      sessionId: `owner-${id}`, threadKey: "codex:remote-thread", cwd: "/owner/worktree",
      shell: "/bin/zsh", createdAt: id, panelHidden: false, status: "running",
    }));
    mocks.remotePtyList.mockResolvedValue(summaries);
    mocks.remotePtySnapshot.mockImplementation(async ({ sessionId }) => ({
      sessionId, cwd: "/owner/worktree", shell: "/bin/zsh", status: "running",
      snapshot: { data: "", seq: 0, timestamp: 1, cols: 80, rows: 24, truncated: false },
    }));
    const windows = [fakeWebContents(7), fakeWebContents(8)];
    const lists: IntegratedTerminalSessionSummary[][] = [];
    for (const sender of windows) {
      mocks.federationWindowIds.add(sender.id);
      mocks.federationTargets.set(sender.id, { scope: "remote", instanceId: "peer-a" });
      await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
        sessionId: `viewer-${sender.id}`, threadKey: "codex:remote-thread", cols: 80, rows: 24,
      });
      lists.push(await invoke(INTEGRATED_TERMINAL_LIST_CHANNEL, sender) as IntegratedTerminalSessionSummary[]);
    }
    expect(lists.map((list) => list.length)).toEqual([3, 3]);
    expect(new Set(lists.flat().map((session) => session.sessionId)).size).toBe(6);
    for (const [index, sender] of windows.entries()) {
      const sessionId = lists[index]![2]!.sessionId;
      await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
        sessionId, attachOnly: true, threadKey: "codex:remote-thread", cols: 80, rows: 24,
      });
      expect(mocks.remotePtySnapshot).toHaveBeenLastCalledWith({ sessionId: "owner-3" });
    }
    mocks.remotePtyEventListener?.({ kind: "output", peerId: "peer-a", params: {
      sessionId: "owner-3", seq: 1, dataBase64: Buffer.from("shared output").toString("base64"),
    } });
    for (const [index, sender] of windows.entries()) {
      expect(sender.send).toHaveBeenCalledWith(INTEGRATED_TERMINAL_OUTPUT_CHANNEL,
        expect.objectContaining({ sessionId: lists[index]![2]!.sessionId, data: "shared output" }));
    }
    expect(mocks.remotePtyOpen).not.toHaveBeenCalled();
  });

  it("resumes a restored remote terminal in the same tab", async () => {
    mocks.remotePtyList.mockResolvedValue([{
      sessionId: "owner-1", threadKey: "codex:remote-thread", cwd: "/owner/worktree",
      shell: "/bin/zsh", createdAt: 1, panelHidden: false, status: "restored", name: "Build",
    }]);
    mocks.remotePtySnapshot.mockImplementation(async ({ sessionId }) => ({
      sessionId, cwd: "/owner/worktree", shell: "/bin/zsh", status: "restored",
      snapshot: { data: "saved", seq: 0, timestamp: 1, cols: 80, rows: 24, truncated: false },
    }));
    const resumedShell = {
      sessionId: "owner-1", cwd: "/owner/worktree", shell: "/bin/zsh", status: "running",
      snapshot: { data: "saved\r\nrestored history", seq: 1, timestamp: 2, cols: 80, rows: 24, truncated: false },
    };
    mocks.remotePtyOpen.mockResolvedValueOnce(resumedShell);
    const sender = fakeWebContents(7);
    mocks.federationWindowIds.add(sender.id);
    mocks.federationTargets.set(sender.id, { scope: "remote", instanceId: "peer-a" });
    const request = { sessionId: "viewer-7", threadKey: "codex:remote-thread", cols: 80, rows: 24 };
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, request);
    expect(mocks.remotePtyOpen).not.toHaveBeenCalled();

    const resumed = await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, { ...request, attachOnly: true, resume: true }) as {
      sessionId: string; status?: string;
    };
    expect(mocks.remotePtyOpen).toHaveBeenCalledWith(expect.objectContaining({
      backend: "codex", threadId: "remote-thread", resumeSessionId: "owner-1",
    }));
    expect(resumed).toMatchObject({ sessionId: "viewer-7", status: "running" });
    const listed = await invoke(INTEGRATED_TERMINAL_LIST_CHANNEL, sender) as IntegratedTerminalSessionSummary[];
    expect(listed).toEqual([expect.objectContaining({ sessionId: "viewer-7", status: "running" })]);
    mocks.remotePtyEventListener?.({ kind: "output", peerId: "peer-a", params: {
      sessionId: "owner-1", seq: 2, dataBase64: Buffer.from("live again").toString("base64"),
    } });
    expect(sender.send).toHaveBeenCalledWith(INTEGRATED_TERMINAL_OUTPUT_CHANNEL,
      expect.objectContaining({ sessionId: "viewer-7", data: "live again" }));
  });

  it("keeps output the resumed shell sends before pty.open replies", async () => {
    mocks.remotePtyList.mockResolvedValue([{
      sessionId: "owner-1", threadKey: "codex:remote-thread", cwd: "/owner/worktree",
      shell: "/bin/zsh", createdAt: 1, panelHidden: false, status: "restored",
    }]);
    // Saved history sits far ahead of the new shell's frame numbers.
    mocks.remotePtySnapshot.mockImplementation(async ({ sessionId }) => ({
      sessionId, cwd: "/owner/worktree", shell: "/bin/zsh", status: "restored",
      snapshot: { data: "saved", seq: 5000, timestamp: 1, cols: 80, rows: 24, truncated: false },
    }));
    const resumedShell = {
      sessionId: "owner-1", cwd: "/owner/worktree", shell: "/bin/zsh", status: "running",
      snapshot: { data: "saved\r\nrestored history", seq: 1, timestamp: 2, cols: 80, rows: 24, truncated: false },
    };
    mocks.remotePtyOpen.mockImplementationOnce(async () => {
      mocks.remotePtyEventListener?.({ kind: "output", peerId: "peer-a", params: {
        sessionId: "owner-1", seq: 2, dataBase64: Buffer.from("first prompt$ ").toString("base64"),
      } });
      return resumedShell;
    });
    const sender = fakeWebContents(7);
    mocks.federationWindowIds.add(sender.id);
    mocks.federationTargets.set(sender.id, { scope: "remote", instanceId: "peer-a" });
    const request = { sessionId: "viewer-7", threadKey: "codex:remote-thread", cols: 80, rows: 24 };
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, request);
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, { ...request, attachOnly: true, resume: true });

    expect(sender.send).toHaveBeenCalledWith(INTEGRATED_TERMINAL_OUTPUT_CHANNEL,
      expect.objectContaining({ sessionId: "viewer-7", data: "first prompt$ ", seq: 2 }));
    expect(sender.send).not.toHaveBeenCalledWith(INTEGRATED_TERMINAL_ERROR_CHANNEL, expect.anything());
  });

  it("releases the saved record when an older owner resumes under a new id", async () => {
    mocks.remotePtyList.mockResolvedValue([{
      sessionId: "owner-1", threadKey: "codex:remote-thread", cwd: "/owner/worktree",
      shell: "/bin/zsh", createdAt: 1, panelHidden: false, status: "restored",
    }]);
    mocks.remotePtySnapshot.mockImplementation(async ({ sessionId }) => ({
      sessionId, cwd: "/owner/worktree", shell: "/bin/zsh", status: "restored",
      snapshot: { data: "saved", seq: 3, timestamp: 1, cols: 80, rows: 24, truncated: false },
    }));
    mocks.remotePtyOpen.mockResolvedValueOnce({ sessionId: "owner-9", cwd: "/owner/worktree", shell: "/bin/zsh" });
    const sender = fakeWebContents(7);
    mocks.federationWindowIds.add(sender.id);
    mocks.federationTargets.set(sender.id, { scope: "remote", instanceId: "peer-a" });
    const request = { sessionId: "viewer-7", threadKey: "codex:remote-thread", cols: 80, rows: 24 };
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, request);
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, { ...request, attachOnly: true, resume: true });

    expect(mocks.remotePtyClose).toHaveBeenCalledWith({ sessionId: "owner-1" });
    expect(mocks.remotePtyClose).not.toHaveBeenCalledWith({ sessionId: "owner-9" });
  });

  it("never attaches one owner shell to a window twice during discovery", async () => {
    const summaries = [1, 2].map((id): IntegratedTerminalSessionSummary => ({
      sessionId: `owner-${id}`, threadKey: "codex:remote-thread", cwd: "/owner/worktree",
      shell: "/bin/zsh", createdAt: id, panelHidden: false, status: "running",
    }));
    mocks.remotePtyList.mockResolvedValue(summaries);
    mocks.remotePtySnapshot.mockImplementation(async ({ sessionId }) => ({
      sessionId, cwd: "/owner/worktree", shell: "/bin/zsh", status: "running",
      snapshot: { data: "", seq: 0, timestamp: 1, cols: 80, rows: 24, truncated: false },
    }));
    mocks.remotePtyOpen.mockResolvedValueOnce({
      sessionId: "owner-3", cwd: "/owner/worktree", shell: "/bin/zsh",
    });
    const sender = fakeWebContents(7);
    mocks.federationWindowIds.add(sender.id);
    mocks.federationTargets.set(sender.id, { scope: "remote", instanceId: "peer-a" });
    const create = async (sessionId: string) => await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
      sessionId, threadKey: "codex:remote-thread", cols: 80, rows: 24,
    });
    await create("viewer-a");
    // A renderer that has not yet heard the session list asks again with a
    // fresh id. Discovery must not hand it a shell this window already holds.
    await create("viewer-b");

    const owners = (await invoke(INTEGRATED_TERMINAL_LIST_CHANNEL, sender) as IntegratedTerminalSessionSummary[])
      .map((session) => session.sessionId);
    expect(owners).toHaveLength(3);
    expect(owners).toContain("viewer-b");
    expect(mocks.remotePtyOpen).toHaveBeenCalledTimes(1);
    mocks.remotePtyEventListener?.({ kind: "output", peerId: "peer-a", params: {
      sessionId: "owner-1", seq: 1, dataBase64: Buffer.from("only once").toString("base64"),
    } });
    const deliveries = vi.mocked(sender.send).mock.calls.filter(([channel, payload]) =>
      channel === INTEGRATED_TERMINAL_OUTPUT_CHANNEL && (payload as { data?: string }).data === "only once");
    expect(deliveries).toHaveLength(1);
  });

  it("routes a local window's create to the local PTY service", async () => {
    const sender = fakeWebContents(1);
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
      threadKey: "codex:local-thread",
      cols: 80,
      rows: 24,
    });
    expect(mocks.localCreateOrAttach).toHaveBeenCalledTimes(1);
    expect(mocks.remotePtyOpen).not.toHaveBeenCalled();
  });

  it("routes a federation window's create to the remote session, never a local spawn", async () => {
    const sender = fakeWebContents(7);
    mocks.federationWindowIds.add(7);
    mocks.federationTargets.set(7, { scope: "remote", instanceId: "peer-a" });

    const response = (await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
      threadKey: "codex:remote-thread",
      cols: 120,
      rows: 32,
    })) as { sessionId: string; cwd: string };

    expect(mocks.remotePtyOpen).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "remote-thread",
      cols: 120,
      rows: 32,
    });
    expect(response.sessionId).toBe("remote-session");
    expect(response.cwd).toBe("/owner/worktree");
    expect(mocks.localCreateOrAttach).not.toHaveBeenCalled();
  });

  it.each([
    ["acp:grok:remote-thread", "acp:grok", "remote-thread"],
    ["acp:claude-code:remote-thread", "acp:claude-code", "remote-thread"],
    ["acp%3Agrok:remote-thread", "acp:grok", "remote-thread"],
    ["acp:grok:remote:thread", "acp:grok", "remote:thread"],
  ])(
    "routes the thread identity %s intact to the owner",
    async (threadKey, backend, threadId) => {
      const sender = fakeWebContents(7);
      mocks.federationWindowIds.add(7);
      mocks.federationTargets.set(7, { scope: "remote", instanceId: "peer-a" });

      await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
        threadKey,
        cols: 120,
        rows: 32,
      });

      expect(mocks.remotePtyOpen).toHaveBeenCalledWith({
        backend,
        threadId,
        cols: 120,
        rows: 32,
      });
      expect(mocks.localCreateOrAttach).not.toHaveBeenCalled();
    },
  );

  it.each(["acp:grok", "acp:grok:", "codex:", "unknown:thread", "acp%ZZ:thread"])(
    "rejects malformed remote thread identity %s before opening a shell",
    async (threadKey) => {
      await expect(invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, fakeWebContents(2), {
        threadKey,
        cols: 80,
        rows: 24,
        federationTarget: { scope: "remote", instanceId: "peer-a" },
      })).rejects.toThrow("Remote terminal thread key is malformed.");
      expect(mocks.remotePtyOpen).not.toHaveBeenCalled();
      expect(mocks.localCreateOrAttach).not.toHaveBeenCalled();
    },
  );

  it("routes a MAIN window's create remotely when the request names an owning instance", async () => {
    const sender = fakeWebContents(2);

    const response = (await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
      threadKey: "codex:remote-pinned",
      cols: 100,
      rows: 30,
      federationTarget: { scope: "remote", instanceId: "peer-a" },
    })) as {
      sessionId: string;
      cwd: string;
    };

    expect(mocks.remotePtyOpen).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "remote-pinned",
      cols: 100,
      rows: 30,
    });
    expect(response.sessionId).toBe("remote-session");
    // The shell runs on the peer — nothing may spawn locally.
    expect(mocks.localCreateOrAttach).not.toHaveBeenCalled();

    // Follow-up traffic routes by session ownership, not window identity.
    await invoke(INTEGRATED_TERMINAL_WRITE_CHANNEL, sender, {
      sessionId: "remote-session",
      data: "ls\n",
    });
    expect(mocks.remotePtyInput).toHaveBeenCalledTimes(1);
    expect(mocks.localWrite).not.toHaveBeenCalled();

    // The merged session list brands the remote session with its owner.
    const sessions = (await invoke(
      INTEGRATED_TERMINAL_LIST_CHANNEL,
      sender,
    )) as Array<{
      sessionId: string;
      remote?: { instanceId: string; instanceLabel: string; celestialIcon?: string };
    }>;
    const remoteSession = sessions.find(
      (session) => session.sessionId === "remote-session",
    );
    expect(remoteSession?.remote).toEqual({
      instanceId: "peer-a",
      instanceLabel: "Peer Mac",
      celestialIcon: "moon",
    });
  });

  it("keeps a MAIN window's local writes off the remote bridge", async () => {
    const sender = fakeWebContents(3);
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
      threadKey: "codex:local-thread",
      cols: 80,
      rows: 24,
    });
    await invoke(INTEGRATED_TERMINAL_WRITE_CHANNEL, sender, {
      sessionId: "local-session",
      data: "pwd\n",
    });
    expect(mocks.localWrite).toHaveBeenCalledTimes(1);
    expect(mocks.remotePtyInput).not.toHaveBeenCalled();
  });

  it("ignores a renderer-supplied target in a federation window: the window target wins", async () => {
    const sender = fakeWebContents(11);
    mocks.federationWindowIds.add(11);
    mocks.federationTargets.set(11, { scope: "remote", instanceId: "peer-a" });

    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
      threadKey: "codex:remote-thread",
      cols: 80,
      rows: 24,
      // A compromised renderer must not be able to steer the pane at a
      // different peer than the window is branded as.
      federationTarget: { scope: "remote", instanceId: "peer-EVIL" },
    });

    const sessions = (await invoke(
      INTEGRATED_TERMINAL_LIST_CHANNEL,
      sender,
    )) as Array<{ remote?: { instanceId: string } }>;
    expect(sessions[0]?.remote?.instanceId).toBe("peer-a");
  });

  it("rejects a main-window target that is malformed, unconnected, or ungranted", async () => {
    const sender = fakeWebContents(4);
    const create = (instanceId: string) =>
      invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
        threadKey: "codex:remote-pinned",
        cols: 80,
        rows: 24,
        federationTarget: { scope: "remote", instanceId },
      });

    // Malformed id never reaches the transport (where an unknown peer could
    // otherwise fall through to the gateway relay as an opaque error).
    await expect(create("x")).rejects.toThrow(/invalid remote terminal/i);
    // Well-formed but not a connected peer.
    await expect(create("peer-unknown")).rejects.toThrow("Studio is not connected.");
    // Connected, but the owner withheld the capability.
    mocks.connectedPeers = [
      {
        target: { scope: "remote" as const, instanceId: "peer-a" },
        label: "Peer Mac",
        capabilities: [],
      },
    ];
    await expect(create("peer-a")).rejects.toThrow(/remote_pty/i);

    expect(mocks.remotePtyOpen).not.toHaveBeenCalled();
    expect(mocks.localCreateOrAttach).not.toHaveBeenCalled();
  });

  it("routes a main window's close and panel-hidden for a remote pane to the bridge", async () => {
    const sender = fakeWebContents(5);
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
      threadKey: "codex:remote-pinned",
      cols: 80,
      rows: 24,
      federationTarget: { scope: "remote", instanceId: "peer-a" },
    });

    await invoke(INTEGRATED_TERMINAL_SET_PANEL_HIDDEN_CHANNEL, sender, {
      sessionId: "remote-session",
      hidden: true,
    });
    expect(mocks.localSetPanelHidden).not.toHaveBeenCalled();
    const hiddenSessions = (await invoke(
      INTEGRATED_TERMINAL_LIST_CHANNEL,
      sender,
    )) as Array<{ panelHidden: boolean }>;
    expect(hiddenSessions[0]?.panelHidden).toBe(true);

    await invoke(INTEGRATED_TERMINAL_CLOSE_CHANNEL, sender, {
      threadKey: "codex:remote-pinned",
    });
    expect(mocks.remotePtyClose).toHaveBeenCalledTimes(1);
    expect(mocks.localClose).not.toHaveBeenCalled();
  });

  // The viewer registry got the same treatment as the local one: a thread
  // groups its remote terminals and no longer names one.
  describe("several remote terminals on one thread", () => {
    /** Two live remote terminals on `codex:remote-pinned` in one window. */
    async function openTwo(sender: ReturnType<typeof fakeWebContents>) {
      mocks.remotePtyOpen
        .mockResolvedValueOnce({
          sessionId: "remote-session-a",
          cwd: "/owner/worktree",
          shell: "/bin/zsh",
        })
        .mockResolvedValueOnce({
          sessionId: "remote-session-b",
          cwd: "/owner/worktree",
          shell: "/bin/zsh",
        });
      const open = async (sessionId?: string) =>
        await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
          ...(sessionId ? { sessionId } : {}),
          threadKey: "codex:remote-pinned",
          cols: 80,
          rows: 24,
          federationTarget: { scope: "remote", instanceId: "peer-a" },
        });
      await open();
      // An id the viewer does not hold opens a second shell on the owner. The
      // owner still mints the id it answers to — the viewer's registry is
      // keyed by the owner's, which is what `pty.attach` will have to name.
      await open("viewer-session-b");
      const sessions = (await invoke(
        INTEGRATED_TERMINAL_LIST_CHANNEL,
        sender,
      )) as Array<{ sessionId: string }>;
      expect(sessions.map((session) => session.sessionId)).toEqual([
        "remote-session-a",
        "viewer-session-b",
      ]);
    }

    it("closes one of them and leaves its sibling running", async () => {
      const sender = fakeWebContents(7);
      await openTwo(sender);

      await invoke(INTEGRATED_TERMINAL_CLOSE_CHANNEL, sender, {
        sessionId: "viewer-session-b",
      });

      expect(mocks.remotePtyClose).toHaveBeenCalledTimes(1);
      expect(mocks.remotePtyClose).toHaveBeenCalledWith({
        sessionId: "remote-session-b",
      });
      const remaining = (await invoke(
        INTEGRATED_TERMINAL_LIST_CHANNEL,
        sender,
      )) as Array<{ sessionId: string }>;
      expect(remaining.map((session) => session.sessionId)).toEqual([
        "remote-session-a",
      ]);
    });

    it("closes nothing when the named remote terminal is already gone", async () => {
      const sender = fakeWebContents(7);
      await openTwo(sender);

      await invoke(INTEGRATED_TERMINAL_CLOSE_CHANNEL, sender, {
        sessionId: "remote-session-that-exited",
        threadKey: "codex:remote-pinned",
      });

      expect(mocks.remotePtyClose).not.toHaveBeenCalled();
      expect(
        ((await invoke(INTEGRATED_TERMINAL_LIST_CHANNEL, sender)) as unknown[])
          .length,
      ).toBe(2);
    });

    // The thread key still means "every terminal this thread owns", which is
    // what a pane whose create has not resolved can ask for.
    it("closes every one of them when the request names the thread", async () => {
      const sender = fakeWebContents(7);
      await openTwo(sender);

      await invoke(INTEGRATED_TERMINAL_CLOSE_CHANNEL, sender, {
        threadKey: "codex:remote-pinned",
      });

      expect(
        mocks.remotePtyClose.mock.calls.map((call) => call[0]),
      ).toEqual([
        { sessionId: "remote-session-a" },
        { sessionId: "remote-session-b" },
      ]);
      expect(
        ((await invoke(INTEGRATED_TERMINAL_LIST_CHANNEL, sender)) as unknown[])
          .length,
      ).toBe(0);
    });
  });

  it("broadcasts local and remote sessions together to a main window", async () => {
    const sender = fakeWebContents(8);
    mocks.channelSubscribers = [sender as unknown as { id: number; send: (...args: unknown[]) => void }];
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
      threadKey: "codex:remote-pinned",
      cols: 80,
      rows: 24,
      federationTarget: { scope: "remote", instanceId: "peer-a" },
    });

    // A LOCAL session change must not blank the remote rows: the renderer
    // replaces its whole list per event.
    mocks.localSessionsChanged?.([
      {
        sessionId: "local-session",
        threadKey: "codex:local-thread",
        cwd: "/local",
        shell: "/bin/zsh",
        panelHidden: false,
        createdAt: 1,
      },
    ]);

    const send = sender.send as unknown as {
      mock: { calls: Array<[string, { sessions: Array<{ sessionId: string }> }]> };
    };
    const lastSessionsEvent = [...send.mock.calls]
      .reverse()
      .find(([channel]) => channel === INTEGRATED_TERMINAL_SESSIONS_CHANNEL);
    expect(
      lastSessionsEvent?.[1].sessions.map((session) => session.sessionId),
    ).toEqual(["local-session", "remote-session"]);
  });

  it("counts an unreported remote session as a quit blocker so it is not killed silently", async () => {
    const sender = fakeWebContents(6);
    mocks.localQuitSnapshot = {
      count: 1,
      sessionIds: ["local-session"],
      threads: [{ sessionId: "local-session", threadKey: "codex:local-thread" }],
    };
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
      threadKey: "codex:remote-pinned",
      cols: 80,
      rows: 24,
      federationTarget: { scope: "remote", instanceId: "peer-a" },
    });

    const snapshot = getIntegratedTerminalQuitSnapshot();
    expect(snapshot.count).toBe(2);
    // The owning peer rides along: the quit dialog cannot name a remote
    // thread by asking the LOCAL thread list about it.
    expect(snapshot.threads).toEqual([
      { sessionId: "local-session", threadKey: "codex:local-thread" },
      {
        sessionId: "remote-session",
        threadKey: "codex:remote-pinned",
        target: { scope: "remote", instanceId: "peer-a" },
        instanceLabel: "Peer Mac",
      },
    ]);
    expect(snapshot.sessionIds).toContain("remote-session");
  });

  it("leaves an idle remote shell out of the quit blockers", async () => {
    const sender = fakeWebContents(6);
    mocks.remotePtyOpen.mockResolvedValueOnce({
      sessionId: "remote-session",
      cwd: "/owner/worktree",
      shell: "/bin/zsh",
      foregroundCommand: false,
    });
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
      threadKey: "codex:remote-pinned",
      cols: 80,
      rows: 24,
      federationTarget: { scope: "remote", instanceId: "peer-a" },
    });

    // A shell sitting at a prompt on the owner is not work in progress, the
    // same way the identical local shell is not.
    expect(getIntegratedTerminalQuitSnapshot()).toEqual({
      count: 0,
      sessionIds: [],
      threads: [],
    });
    expect(getIntegratedTerminalQuitSnapshot({ includeIdle: true }).sessionIds).toEqual(["remote-session"]);
  });

  it("keeps a session blocking when the owner's state message is malformed", async () => {
    const sender = fakeWebContents(6);
    mocks.remotePtyOpen.mockResolvedValueOnce({
      sessionId: "remote-session",
      cwd: "/owner/worktree",
      shell: "/bin/zsh",
      foregroundCommand: true,
    });
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
      threadKey: "codex:remote-pinned",
      cols: 80,
      rows: 24,
      federationTarget: { scope: "remote", instanceId: "peer-a" },
    });

    // The params reach the bridge through an unchecked cast. Anything but an
    // explicit `false` has to stay blocking: dropping a running shell out of
    // the quit blocker is the one direction this must never fail in.
    mocks.remotePtyEventListener?.({
      kind: "state",
      peerId: "peer-a",
      params: { sessionId: "remote-session" },
    });

    expect(getIntegratedTerminalQuitSnapshot().count).toBe(1);
  });

  it("re-counts a remote shell once the owner reports a command running", async () => {
    const sender = fakeWebContents(6);
    mocks.remotePtyOpen.mockResolvedValueOnce({
      sessionId: "remote-session",
      cwd: "/owner/worktree",
      shell: "/bin/zsh",
      foregroundCommand: false,
    });
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
      threadKey: "codex:remote-pinned",
      cols: 80,
      rows: 24,
      federationTarget: { scope: "remote", instanceId: "peer-a" },
    });

    mocks.remotePtyEventListener?.({
      kind: "state",
      peerId: "peer-a",
      params: { sessionId: "remote-session", foregroundCommand: true },
    });

    const snapshot = getIntegratedTerminalQuitSnapshot();
    expect(snapshot.count).toBe(1);
    expect(snapshot.threads).toEqual([
      {
        sessionId: "remote-session",
        threadKey: "codex:remote-pinned",
        target: { scope: "remote", instanceId: "peer-a" },
        instanceLabel: "Peer Mac",
      },
    ]);
  });

  it("reveals a remote terminal in the window that owns it", async () => {
    const federationWindow = fakeWebContents(11);
    mocks.federationWindowIds.add(11);
    mocks.federationTargets.set(11, { scope: "remote", instanceId: "peer-a" });
    const otherWindow = fakeWebContents(12);
    mocks.channelSubscribers = [
      federationWindow as unknown as { id: number; send: (...args: unknown[]) => void },
      otherWindow as unknown as { id: number; send: (...args: unknown[]) => void },
    ];
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, federationWindow, {
      threadKey: "codex:remote-thread",
      cols: 80,
      rows: 24,
    });
    await invoke(INTEGRATED_TERMINAL_SET_PANEL_HIDDEN_CHANNEL, federationWindow, {
      sessionId: "remote-session",
      hidden: true,
    });

    const result = revealIntegratedTerminal("remote-session");

    // Asking only the LOCAL PTY registry reported "no such session" and the
    // quit dialog's terminal row silently did nothing.
    expect(result.revealed).toBe(true);
    expect(result.owner).toBe(federationWindow);
    const revealCalls = (
      federationWindow.send as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls.filter(
      ([channel]) => channel === INTEGRATED_TERMINAL_REVEAL_CHANNEL,
    );
    expect(revealCalls).toHaveLength(1);
    // A window that does not own the session must not open a terminal panel
    // for a thread it may not even have.
    expect(
      (otherWindow.send as unknown as { mock: { calls: unknown[][] } }).mock.calls,
    ).toHaveLength(0);
  });

  it("reports nothing to reveal when no window owns the terminal", async () => {
    mocks.localRevealSession.mockReturnValue(undefined);

    expect(revealIntegratedTerminal("terminal-vanished").revealed).toBe(false);
  });

  // Remote mounts allocate a PTY per viewer window, so the same peer thread
  // open twice is two terminals with two ids. Addressing the id is what makes
  // this answerable at all: by thread, the reveal had to pick one of the two
  // windows and could only promise that its choice had the thread.
  it("reveals the exact terminal when two windows host the same remote thread", async () => {
    const first = fakeWebContents(21);
    const second = fakeWebContents(22);
    for (const [id, sender] of [
      [21, first],
      [22, second],
    ] as const) {
      mocks.federationWindowIds.add(id);
      mocks.federationTargets.set(id, { scope: "remote", instanceId: "peer-a" });
      mocks.remotePtyOpen.mockResolvedValueOnce({
        sessionId: `remote-session-${id}`,
        cwd: "/owner/worktree",
        shell: "/bin/zsh",
      });
      await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
        threadKey: "codex:shared-thread",
        cols: 80,
        rows: 24,
      });
    }

    expect(revealIntegratedTerminal("remote-session-21").owner).toBe(first);
    expect(revealIntegratedTerminal("remote-session-22").owner).toBe(second);
  });

  // A local shell and a peer's shell can share a thread key. Naming the
  // instance must reach the peer's session, not the local registry.
  it("skips the local registry when the caller names an owning instance", async () => {
    mocks.localRevealSession.mockReturnValue({ threadKey: "codex:shared-key" });
    const federationWindow = fakeWebContents(31);
    mocks.federationWindowIds.add(31);
    mocks.federationTargets.set(31, { scope: "remote", instanceId: "peer-a" });
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, federationWindow, {
      threadKey: "codex:shared-key",
      cols: 80,
      rows: 24,
    });

    const result = revealIntegratedTerminal("remote-session", {
      instanceId: "peer-a",
    });

    expect(mocks.localRevealSession).not.toHaveBeenCalled();
    expect(result.owner).toBe(federationWindow);

    // ...and a different instance owns nothing here.
    expect(
      revealIntegratedTerminal("remote-session", { instanceId: "peer-b" })
        .revealed,
    ).toBe(false);
  });

  it("reveals a local terminal session only to local windows and never to a remote federation viewer", () => {
    mocks.localRevealSession.mockReturnValue({ threadKey: "codex:local-thread" });
    const localWindow = fakeWebContents(41);
    const federationWindow = fakeWebContents(42);
    const destroyedLocalWindow = {
      id: 43,
      isDestroyed: () => true,
      once: vi.fn(),
      send: vi.fn(),
    } as unknown as WebContents;
    mocks.federationWindowIds.add(42);
    mocks.federationTargets.set(42, { scope: "remote", instanceId: "peer-a" });
    mocks.channelSubscribers = [
      localWindow as unknown as { id: number; send: (...args: unknown[]) => void },
      federationWindow as unknown as { id: number; send: (...args: unknown[]) => void },
      destroyedLocalWindow as unknown as { id: number; send: (...args: unknown[]) => void },
    ];

    const result = revealIntegratedTerminal("local-session-1");

    expect(result).toEqual({ revealed: true });
    expect(localWindow.send).toHaveBeenCalledExactlyOnceWith(
      INTEGRATED_TERMINAL_REVEAL_CHANNEL,
      { sessionId: "local-session-1", threadKey: "codex:local-thread" },
    );
    expect(federationWindow.send).not.toHaveBeenCalled();
    expect(destroyedLocalWindow.send).not.toHaveBeenCalled();
  });

  it("throws for a federation window with no remote target instead of spawning locally", async () => {
    const sender = fakeWebContents(9);
    mocks.federationWindowIds.add(9);
    // Deliberately no target registered for id 9.

    await expect(
      invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
        threadKey: "codex:remote-thread",
        cols: 80,
        rows: 24,
      }),
    ).rejects.toThrow(/no federation target/);
    expect(mocks.localCreateOrAttach).not.toHaveBeenCalled();
    expect(mocks.remotePtyOpen).not.toHaveBeenCalled();
  });

  it("keeps a federation window's writes off the local service", async () => {
    const sender = fakeWebContents(7);
    mocks.federationWindowIds.add(7);
    mocks.federationTargets.set(7, { scope: "remote", instanceId: "peer-a" });
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
      threadKey: "codex:remote-thread",
      cols: 80,
      rows: 24,
    });

    await invoke(INTEGRATED_TERMINAL_WRITE_CHANNEL, sender, {
      sessionId: "remote-session",
      data: "echo hi\r",
    });
    expect(mocks.localWrite).not.toHaveBeenCalled();
    expect(mocks.remotePtyInput).toHaveBeenCalledWith({
      sessionId: "remote-session",
      dataBase64: Buffer.from("echo hi\r", "utf8").toString("base64"),
    });
  });

  it("lists only the federation window's own remote sessions", async () => {
    const remoteSender = fakeWebContents(7);
    mocks.federationWindowIds.add(7);
    mocks.federationTargets.set(7, { scope: "remote", instanceId: "peer-a" });
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, remoteSender, {
      threadKey: "codex:remote-thread",
      cols: 80,
      rows: 24,
    });

    const remoteList = (await invoke(
      INTEGRATED_TERMINAL_LIST_CHANNEL,
      remoteSender,
    )) as { sessionId: string }[];
    expect(remoteList.map((session) => session.sessionId)).toEqual([
      "remote-session",
    ]);

    const otherRemoteSender = fakeWebContents(8);
    mocks.federationWindowIds.add(8);
    mocks.federationTargets.set(8, { scope: "remote", instanceId: "peer-b" });
    const otherList = (await invoke(
      INTEGRATED_TERMINAL_LIST_CHANNEL,
      otherRemoteSender,
    )) as unknown[];
    expect(otherList).toEqual([]);
  });

  it("closes the remote session when the federation window closes the pane", async () => {
    const sender = fakeWebContents(7);
    mocks.federationWindowIds.add(7);
    mocks.federationTargets.set(7, { scope: "remote", instanceId: "peer-a" });
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
      threadKey: "codex:remote-thread",
      cols: 80,
      rows: 24,
    });

    await invoke(INTEGRATED_TERMINAL_CLOSE_CHANNEL, sender, {
      sessionId: "remote-session",
    });
    expect(mocks.remotePtyClose).toHaveBeenCalledWith({
      sessionId: "remote-session",
    });
  });

  it.each(["synchronous", "asynchronous"])("retries a terminal open after a %s permission denial", async (failure) => {
    const sender = fakeWebContents(7);
    mocks.federationWindowIds.add(7);
    mocks.federationTargets.set(7, { scope: "remote", instanceId: "peer-a" });
    const denied = new Error("The target does not allow remote shells.");
    if (failure === "synchronous") {
      mocks.remotePtyFailure = denied;
    } else {
      mocks.remotePtyOpen.mockRejectedValueOnce(denied);
    }
    const request = { threadKey: "codex:remote-thread", cols: 80, rows: 24 };
    await expect(invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, request))
      .rejects.toThrow("does not allow remote shells");

    // The owner enables shells. Retrying the same pane must create a new
    // request instead of reusing the original rejected promise.
    mocks.remotePtyFailure = undefined;
    await expect(invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, request))
      .resolves.toMatchObject({ sessionId: "remote-session" });
    expect(mocks.remotePtyOpen).toHaveBeenCalledTimes(failure === "synchronous" ? 1 : 2);
  });

  it("honors a close issued while the remote open is still in flight", async () => {
    const sender = fakeWebContents(7);
    mocks.federationWindowIds.add(7);
    mocks.federationTargets.set(7, { scope: "remote", instanceId: "peer-a" });
    let releaseOpen: (() => void) | undefined;
    mocks.remotePtyOpen.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseOpen = resolve;
      });
      return {
        sessionId: "remote-session",
        cwd: "/owner/worktree",
        shell: "/bin/zsh",
      };
    });

    const createPromise = invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
      threadKey: "codex:remote-thread",
      cols: 80,
      rows: 24,
    });
    await vi.waitFor(() => {
      expect(releaseOpen).toBeTypeOf("function");
    });
    // The user dismisses the panel before the owner finished spawning.
    await invoke(INTEGRATED_TERMINAL_CLOSE_CHANNEL, sender, {
      threadKey: "codex:remote-thread",
    });
    releaseOpen!();

    await expect(createPromise).rejects.toThrow(/closed before it finished/);
    // The just-spawned owner session is released, and nothing was registered
    // that could broadcast the dismissed pane back open.
    await vi.waitFor(() => {
      expect(mocks.remotePtyClose).toHaveBeenCalledWith({
        sessionId: "remote-session",
      });
    });
    const list = (await invoke(
      INTEGRATED_TERMINAL_LIST_CHANNEL,
      sender,
    )) as unknown[];
    expect(list).toEqual([]);
  });

  it("coalesces concurrent creates for one thread into a single remote open", async () => {
    const sender = fakeWebContents(7);
    mocks.federationWindowIds.add(7);
    mocks.federationTargets.set(7, { scope: "remote", instanceId: "peer-a" });
    let releaseOpen: (() => void) | undefined;
    mocks.remotePtyOpen.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseOpen = resolve;
      });
      return {
        sessionId: "remote-session",
        cwd: "/owner/worktree",
        shell: "/bin/zsh",
      };
    });

    const request = { threadKey: "codex:remote-thread", cols: 80, rows: 24 };
    const first = invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, request);
    await vi.waitFor(() => {
      expect(releaseOpen).toBeTypeOf("function");
    });
    const second = invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, request);
    releaseOpen!();

    const [firstResponse, secondResponse] = (await Promise.all([
      first,
      second,
    ])) as { sessionId: string }[];
    expect(firstResponse.sessionId).toBe("remote-session");
    expect(secondResponse.sessionId).toBe("remote-session");
    expect(mocks.remotePtyOpen).toHaveBeenCalledTimes(1);
  });

  it("repaints from its own reattach only when that is ahead of the pane", async () => {
    const sender = fakeWebContents(7);
    mocks.federationWindowIds.add(7);
    mocks.federationTargets.set(7, { scope: "remote", instanceId: "peer-a" });
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, { threadKey: "codex:remote-thread", cols: 80, rows: 24 });
    const reattached = (seq: number) => mocks.remotePtyEventListener!({
      kind: "output", peerId: "peer-a", reattached: true,
      params: { sessionId: "remote-session", seq, dataBase64: "",
        snapshot: { data: "screen " + seq, seq, timestamp: 1, cols: 80, rows: 24, truncated: false } },
    });
    const painted = () => (sender.send as ReturnType<typeof vi.fn>).mock.calls
      .filter(([channel]) => channel === "integrated-terminal:output")
      .map(([, payload]) => (payload as { snapshot: { data: string } }).snapshot.data);
    reattached(2);
    reattached(2);
    reattached(1);
    expect(painted()).toEqual(["screen 2"]);
  });

  it("surfaces a stream sequence gap instead of silently repairing it", async () => {
    const sender = fakeWebContents(7);
    mocks.federationWindowIds.add(7);
    mocks.federationTargets.set(7, { scope: "remote", instanceId: "peer-a" });
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
      threadKey: "codex:remote-thread",
      cols: 80,
      rows: 24,
    });
    const emit = mocks.remotePtyEventListener!;

    emit({
      kind: "output",
      peerId: "peer-a",
      params: {
        sessionId: "remote-session",
        seq: 1,
        dataBase64: Buffer.from("one").toString("base64"),
      },
    });
    emit({
      kind: "output",
      peerId: "peer-a",
      params: {
        sessionId: "remote-session",
        seq: 3,
        dataBase64: Buffer.from("three").toString("base64"),
      },
    });

    const sends = (sender.send as ReturnType<typeof vi.fn>).mock.calls;
    const errorSend = sends.find(
      ([channel]) => channel === "integrated-terminal:error",
    );
    expect(errorSend?.[1]).toMatchObject({
      sessionId: "remote-session",
      message: expect.stringMatching(/skipped from frame 1 to 3/),
    });
    // The frames that DID arrive still render.
    const outputSends = sends.filter(
      ([channel]) => channel === "integrated-terminal:output",
    );
    expect(outputSends.map(([, payload]) => (payload as { data: string }).data))
      .toEqual(["one", "three"]);
  });

  it("acks consumed output every 256 KiB", async () => {
    const sender = fakeWebContents(7);
    mocks.federationWindowIds.add(7);
    mocks.federationTargets.set(7, { scope: "remote", instanceId: "peer-a" });
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, {
      threadKey: "codex:remote-thread",
      cols: 80,
      rows: 24,
    });
    const emit = mocks.remotePtyEventListener!;

    const chunk = "x".repeat(128 * 1024);
    emit({
      kind: "output",
      peerId: "peer-a",
      params: {
        sessionId: "remote-session",
        seq: 1,
        dataBase64: Buffer.from(chunk).toString("base64"),
      },
    });
    expect(mocks.remotePtyAck).not.toHaveBeenCalled();
    emit({
      kind: "output",
      peerId: "peer-a",
      params: {
        sessionId: "remote-session",
        seq: 2,
        dataBase64: Buffer.from(chunk).toString("base64"),
      },
    });
    expect(mocks.remotePtyAck).toHaveBeenCalledWith({
      sessionId: "remote-session",
      bytes: 256 * 1024,
    });
  });

  it("replays viewer-buffered output when a pane re-attaches", async () => {
    const sender = fakeWebContents(7);
    mocks.federationWindowIds.add(7);
    mocks.federationTargets.set(7, { scope: "remote", instanceId: "peer-a" });
    const request = { threadKey: "codex:remote-thread", cols: 80, rows: 24 };
    await invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, sender, request);
    mocks.remotePtyEventListener!({
      kind: "output",
      peerId: "peer-a",
      params: {
        sessionId: "remote-session",
        seq: 1,
        dataBase64: Buffer.from("scrollback line").toString("base64"),
      },
    });

    const reattached = (await invoke(
      INTEGRATED_TERMINAL_CREATE_CHANNEL,
      sender,
      request,
    )) as { sessionId: string; buffer?: string };
    expect(reattached.sessionId).toBe("remote-session");
    expect(reattached.buffer).toBe("scrollback line");
    expect(mocks.remotePtyOpen).toHaveBeenCalledTimes(1);
  });
});

describe("remote terminal resize reaches the wire only when it has to", () => {
  const OPEN = { threadKey: "codex:remote-thread", cols: 120, rows: 32 };

  async function openRemotePane(id = 7) {
    const sender = fakeWebContents(id);
    mocks.federationWindowIds.add(id);
    mocks.federationTargets.set(id, { scope: "remote", instanceId: "peer-a" });
    const opened = (await invoke(
      INTEGRATED_TERMINAL_CREATE_CHANNEL,
      sender,
      OPEN,
    )) as { sessionId: string };
    return { sender, sessionId: opened.sessionId };
  }

  const resize = (sender: WebContents, sessionId: string, cols: number, rows: number) =>
    invoke(INTEGRATED_TERMINAL_RESIZE_CHANNEL, sender, { sessionId, cols, rows });

  beforeEach(() => {
    // Before the reset, so every coalescer the tests build reads fake time.
    vi.useFakeTimers();
    resetIpcHarness();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // The headline case. `IntegratedTerminal` runs `fitAddon.fit()` once the
  // session attaches, and a pane that was opened at the size it fits to
  // proposes that same grid straight back. Measured against the real
  // renderer in headless Chromium, attaching a Star Map terminal card sent
  // TWO resizes, both identical to the grid the session was opened at.
  it("drops a post-attach fit that restates the size the session opened at", async () => {
    const { sender, sessionId } = await openRemotePane();
    await resize(sender, sessionId, OPEN.cols, OPEN.rows);
    await resize(sender, sessionId, OPEN.cols, OPEN.rows);
    expect(mocks.remotePtyResize).not.toHaveBeenCalled();
  });

  it("drops a repeat of the size this pane last sent", async () => {
    const { sender, sessionId } = await openRemotePane();
    await resize(sender, sessionId, 100, 30);
    expect(mocks.remotePtyResize).toHaveBeenCalledTimes(1);
    // Far enough past the interval that pacing cannot be what dropped it.
    vi.advanceTimersByTime(500);
    await resize(sender, sessionId, 100, 30);
    expect(mocks.remotePtyResize).toHaveBeenCalledTimes(1);
  });

  it("sends a size the pane has not asked for yet", async () => {
    const { sender, sessionId } = await openRemotePane();
    await resize(sender, sessionId, 90, 20);
    expect(mocks.remotePtyResize).toHaveBeenCalledWith({
      sessionId: "remote-session",
      cols: 90,
      rows: 20,
    });
  });

  // A grip drag crosses a column boundary every few pixels, and every one of
  // those frames is a genuinely different size that survives deduplication.
  // Without pacing each one is its own round trip.
  it("paces a drag burst and still lands on the size it ended at", async () => {
    const { sender, sessionId } = await openRemotePane();
    for (let rows = 10; rows < 40; rows++) {
      await resize(sender, sessionId, 100, rows);
      vi.advanceTimersByTime(4);
    }
    await vi.advanceTimersByTimeAsync(100);
    // 30 distinct sizes over 120ms of drag reach the wire as 4: the leading
    // edge, two paced sends, and the trailing edge. Pinned for the whole
    // gesture rather than bounded, so a change to the pacing shows up as one
    // reviewable diff line.
    expect(mocks.remotePtyResize).toHaveBeenCalledTimes(4);
    const last = mocks.remotePtyResize.mock.calls.at(-1)?.[0];
    expect(last).toEqual({ sessionId: "remote-session", cols: 100, rows: 39 });
  });

  // The record belongs to the session, and `pty.open` spawns a fresh PTY for
  // every open, so one session's record must never speak for another's.
  it("keeps one session's sent sizes out of another session's record", async () => {
    const first = await openRemotePane(7);
    mocks.remotePtyOpen.mockResolvedValueOnce({
      sessionId: "remote-session-2",
      cwd: "/owner/worktree",
      shell: "/bin/zsh",
    });
    const second = await openRemotePane(8);
    expect(second.sessionId).toBe("remote-session-2");

    await resize(first.sender, first.sessionId, 100, 30);
    vi.advanceTimersByTime(500);
    await resize(second.sender, second.sessionId, 100, 30);

    expect(mocks.remotePtyResize.mock.calls.map((call) => call[0])).toEqual([
      { sessionId: "remote-session", cols: 100, rows: 30 },
      { sessionId: "remote-session-2", cols: 100, rows: 30 },
    ]);
  });

  it("does not send a paced resize for a session that was closed first", async () => {
    const { sender, sessionId } = await openRemotePane();
    await resize(sender, sessionId, 100, 30);
    expect(mocks.remotePtyResize).toHaveBeenCalledTimes(1);
    await resize(sender, sessionId, 101, 31);
    await invoke(INTEGRATED_TERMINAL_CLOSE_CHANNEL, sender, { sessionId });
    await vi.advanceTimersByTimeAsync(200);
    expect(mocks.remotePtyResize).toHaveBeenCalledTimes(1);
  });

  // A resize RPC that fails after it went out must not be remembered as
  // sent. `IntegratedTerminal` relies on exactly this: a rejected resize is
  // retried by the next fit of the same grid instead of deduplicated away.
  it("re-sends a size whose resize RPC was rejected", async () => {
    const { sender, sessionId } = await openRemotePane();
    mocks.remotePtyResize.mockRejectedValueOnce(new Error("peer unreachable"));
    await resize(sender, sessionId, 100, 30);
    await vi.advanceTimersByTimeAsync(500);
    await resize(sender, sessionId, 100, 30);
    expect(mocks.remotePtyResize.mock.calls.map((call) => call[0])).toEqual([
      { sessionId: "remote-session", cols: 100, rows: 30 },
      { sessionId: "remote-session", cols: 100, rows: 30 },
    ]);
  });

  it("does not send a paced resize after the bridge is disposed", async () => {
    const { sender, sessionId } = await openRemotePane();
    await resize(sender, sessionId, 100, 30);
    await resize(sender, sessionId, 101, 31);
    expect(mocks.remotePtyResize).toHaveBeenCalledTimes(1);
    void disposeIntegratedTerminalIpcHandlers();
    await vi.advanceTimersByTimeAsync(200);
    expect(mocks.remotePtyResize).toHaveBeenCalledTimes(1);
  });
});
