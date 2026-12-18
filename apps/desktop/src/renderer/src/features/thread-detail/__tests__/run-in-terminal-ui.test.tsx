import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppServerThreadActivityDetail } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "../../../lib/desktop-api";
import { useIntegratedTerminals } from "../../../lib/useIntegratedTerminals";
import { TranscriptCodeBlock } from "../TranscriptCodeBlock";
import { TranscriptCommandOutput } from "../TranscriptCommandOutput";
import { TranscriptTerminalActionContext } from "../TranscriptTerminalActionContext";

afterEach(() => {
  cleanup();
});

describe("Run in terminal transcript UI actions", () => {
  it("renders Run in terminal on shell Markdown blocks only and invokes handler solely on explicit click", () => {
    const onRun = vi.fn();

    render(
      <TranscriptTerminalActionContext.Provider value={onRun}>
        <TranscriptCodeBlock code={"$ pnpm test\n"} languageClassName="language-bash">
          <code>$ pnpm test</code>
        </TranscriptCodeBlock>
        <TranscriptCodeBlock code={"const x = 1;\n"} languageClassName="language-typescript">
          <code>const x = 1;</code>
        </TranscriptCodeBlock>
      </TranscriptTerminalActionContext.Provider>,
    );

    // Must never auto-execute on mount.
    expect(onRun).not.toHaveBeenCalled();

    // Only the bash block has the play button; typescript block omits it.
    const buttons = screen.getAllByRole("button", { name: "Run in terminal" });
    expect(buttons).toHaveLength(1);

    fireEvent.click(buttons[0]!);
    expect(onRun).toHaveBeenCalledTimes(1);
    expect(onRun).toHaveBeenCalledWith("pnpm test");
  });

  it("omits Run in terminal on shell blocks when no terminal action context is provided", () => {
    render(
      <TranscriptCodeBlock code={"echo hi\n"} languageClassName="language-sh">
        <code>echo hi</code>
      </TranscriptCodeBlock>,
    );
    expect(screen.queryByRole("button", { name: "Run in terminal" })).not.toBeInTheDocument();
  });

  it("renders Run in terminal on shell command cards (Codex/Claude/ACP) and omits it on non-shell tool cards", () => {
    const onRun = vi.fn();
    const shellDetail: AppServerThreadActivityDetail = {
      id: "cmd-1",
      label: "Run pytest",
      kind: "command",
      command: {
        displayCommand: "pytest -q",
        rawCommand: "pytest -q",
        cwd: "/workspace/app",
        source: "shell",
        exitCode: 0,
        output: "3 passed\n",
      },
    };
    const toolDetail: AppServerThreadActivityDetail = {
      id: "tool-1",
      label: "Read file",
      kind: "command",
      command: {
        displayCommand: "read_file",
        rawCommand: "read_file",
        source: "tool",
        output: "file contents",
      },
    };

    render(
      <TranscriptTerminalActionContext.Provider value={onRun}>
        <TranscriptCommandOutput detail={shellDetail} />
        <TranscriptCommandOutput detail={toolDetail} />
      </TranscriptTerminalActionContext.Provider>,
    );

    expect(onRun).not.toHaveBeenCalled();
    const runButtons = screen.getAllByRole("button", { name: "Run in terminal" });
    expect(runButtons).toHaveLength(1);

    fireEvent.click(runButtons[0]!);
    expect(onRun).toHaveBeenCalledTimes(1);
    expect(onRun).toHaveBeenCalledWith("pytest -q", { cwd: "/workspace/app" });
  });

  it("reuses a running terminal pane or creates one (local and remote) and consumes pending commands once", async () => {
    const desktopApi = {
      listIntegratedTerminals: vi.fn(async () => []),
      onIntegratedTerminalSessions: vi.fn(() => () => {}),
    } as unknown as DesktopApi;

    const { result } = renderHook(() => useIntegratedTerminals(desktopApi));
    await act(async () => {
      await Promise.resolve();
    });

    // When no pane exists, runInTerminal creates a new pane in the requested cwd and queues the command.
    act(() => {
      result.current.runInTerminal({
        threadKey: "codex:thread-1",
        command: "git status",
        cwd: "/workspace/repo",
      });
    });

    expect(result.current.panes).toHaveLength(1);
    const firstSessionId = result.current.panes[0]!.sessionId;
    expect(result.current.panes[0]!.cwd).toBe("/workspace/repo");
    expect(result.current.isPanelOpen("codex:thread-1")).toBe(true);
    const firstPending = result.current.pendingCommandBySession[firstSessionId];
    expect(firstPending?.command).toBe("git status");

    // Calling runInTerminal again reuses the existing running pane instead of spawning a duplicate.
    act(() => {
      result.current.runInTerminal({
        threadKey: "codex:thread-1",
        command: "pnpm test",
        cwd: "/workspace/repo",
      });
    });
    expect(result.current.panes).toHaveLength(1);
    const secondPending = result.current.pendingCommandBySession[firstSessionId];
    expect(secondPending?.command).toBe("pnpm test");
    expect(secondPending?.id).toBeGreaterThan(firstPending!.id);

    // Consuming with a stale id does not clear the newer pending command.
    act(() => {
      result.current.consumePendingCommand(firstSessionId, firstPending!.id);
    });
    expect(result.current.pendingCommandBySession[firstSessionId]?.id).toBe(secondPending!.id);

    // Consuming with the matching id clears it.
    act(() => {
      result.current.consumePendingCommand(firstSessionId, secondPending!.id);
    });
    expect(result.current.pendingCommandBySession[firstSessionId]).toBeUndefined();

    // Federated remote thread creates a remote-targeted pane.
    const remote = {
      instanceId: "inst-remote-1",
      instanceLabel: "Build Box",
      target: {
        instanceId: "inst-remote-1",
        scope: "remote" as const,
      },
    };
    act(() => {
      result.current.runInTerminal({
        threadKey: "remote:inst-remote-1:codex:thread-remote",
        command: "uname -a",
        cwd: "/srv/build",
        remote,
      });
    });
    const remotePane = result.current.panes.find(
      (p) => p.threadKey === "remote:inst-remote-1:codex:thread-remote",
    );
    expect(remotePane?.remote?.instanceId).toBe("inst-remote-1");
    expect(result.current.pendingCommandBySession[remotePane!.sessionId]?.command).toBe("uname -a");
  });

  it("reuses a newly created pending pane on rapid double runInTerminal in one tick and ignores a closed pending pane", async () => {
    const desktopApi = {
      listIntegratedTerminals: vi.fn(async () => []),
      onIntegratedTerminalSessions: vi.fn(() => () => {}),
      closeIntegratedTerminal: vi.fn(async () => undefined),
    } as unknown as DesktopApi;

    const { result } = renderHook(() => useIntegratedTerminals(desktopApi));
    await act(async () => {
      await Promise.resolve();
    });

    // Two synchronous calls before React re-renders must spawn only 1 pane, not 2 duplicates.
    act(() => {
      result.current.runInTerminal({ threadKey: "codex:rapid", command: "echo first", cwd: "/w" });
      result.current.runInTerminal({ threadKey: "codex:rapid", command: "echo second", cwd: "/w" });
    });
    expect(result.current.panes).toHaveLength(1);
    const firstId = result.current.panes[0]!.sessionId;
    expect(result.current.pendingCommandBySession[firstId]?.command).toBe("echo second");

    // Closing that pending pane and immediately calling runInTerminal in the same tick creates a new pane.
    act(() => {
      result.current.closeTerminal({ threadKey: "codex:rapid", sessionId: firstId });
      result.current.runInTerminal({ threadKey: "codex:rapid", command: "echo after-close", cwd: "/w" });
    });
    expect(result.current.panes).toHaveLength(1);
    const secondId = result.current.panes[0]!.sessionId;
    expect(secondId).not.toBe(firstId);
    expect(result.current.pendingCommandBySession[secondId]?.command).toBe("echo after-close");
  });

  it("ignores a closing live settled session when runInTerminal is called before async IPC broadcast", async () => {
    let emitSessions!: (event: { sessions: Array<Record<string, unknown>> }) => void;
    let resolveClose!: () => void;
    const desktopApi = {
      listIntegratedTerminals: vi.fn(async () => [
        {
          sessionId: "live-session-1",
          threadKey: "codex:live-close",
          cwd: "/w",
          shell: "/bin/zsh",
          panelHidden: false,
          status: "running",
          createdAt: 1,
        },
      ]),
      onIntegratedTerminalSessions: vi.fn((cb: (event: { sessions: Array<Record<string, unknown>> }) => void) => {
        emitSessions = cb;
        return () => {};
      }),
      closeIntegratedTerminal: vi.fn(
        () => new Promise<void>((resolve) => { resolveClose = resolve; }),
      ),
      setIntegratedTerminalPanelHidden: vi.fn(async () => undefined),
    } as unknown as DesktopApi;

    const { result } = renderHook(() => useIntegratedTerminals(desktopApi));
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.sessions).toHaveLength(1);

    // Close the settled live session and immediately click Run in terminal before the close IPC resolves/broadcasts.
    act(() => {
      result.current.closeTerminal({ threadKey: "codex:live-close", sessionId: "live-session-1" });
      result.current.runInTerminal({ threadKey: "codex:live-close", command: "pnpm test", cwd: "/w" });
    });

    // Must spawn a brand-new pane rather than queueing onto the closing live-session-1.
    expect(result.current.pendingCommandBySession["live-session-1"]).toBeUndefined();
    const pendingEntries = Object.entries(result.current.pendingCommandBySession);
    expect(pendingEntries).toHaveLength(1);
    const [newSessionId, pendingCmd] = pendingEntries[0]!;
    expect(newSessionId).not.toBe("live-session-1");
    expect(pendingCmd.command).toBe("pnpm test");

    // When the close IPC completes and broadcasts session removal, the new pane's command survives.
    await act(async () => {
      resolveClose();
      emitSessions({ sessions: [] });
      await Promise.resolve();
    });
    expect(result.current.pendingCommandBySession[newSessionId]?.command).toBe("pnpm test");
    expect(result.current.panes.some((pane) => pane.sessionId === newSessionId)).toBe(true);
  });
});
