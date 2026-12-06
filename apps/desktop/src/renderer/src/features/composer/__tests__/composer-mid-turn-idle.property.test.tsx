import "@testing-library/jest-dom/vitest";
import fc from "fast-check";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { AppServerReadThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "../../../lib/desktop-api";
import { useThreadSessionState } from "../../../lib/useThreadSessionState";
import { Composer } from "../Composer";

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

function makeThread(
  id: string,
  overrides: Partial<NavigationThreadSummary> = {},
): NavigationThreadSummary {
  return {
    id,
    source: "codex",
    title: `Thread ${id}`,
    titleSource: "explicit",
    linkedDirectories: [],
    inbox: { inInbox: false },
    updatedAt: 1_000,
    ...overrides,
  };
}

function makeIdleReadResponse(threadId: string): AppServerReadThreadResponse {
  return {
    backend: "codex",
    fetchedAt: Date.now(),
    threadId,
    threadStatus: "idle",
    replay: {
      entries: [],
      messages: [],
      pagination: {
        supportsPagination: false,
        hasPreviousPage: false,
      },
    },
  };
}

type SessionSnapshot = ReturnType<typeof useThreadSessionState>;

function SessionComposerHarness(props: {
  desktopApi: DesktopApi;
  thread: NavigationThreadSummary;
  mountComposer: boolean;
  onSession: (session: SessionSnapshot) => void;
}) {
  const session = useThreadSessionState({
    desktopApi: props.desktopApi,
    thread: props.thread,
  });
  props.onSession(session);

  return props.mountComposer ? (
    <Composer
      activeTurnConfirmed={session.activeTurnConfirmed}
      activeTurnId={session.activeTurnId}
      desktopApi={props.desktopApi}
      disabled={false}
      onActiveTurnIdChange={session.setActiveTurnId}
      onPendingStatusChange={session.setPendingStatusText}
      skills={[]}
      thread={props.thread}
    />
  ) : null;
}

type MountPoint = "before-start" | "after-turn-started" | "after-item-started" | "remount-mid-turn";

async function runMidTurnIdleScenario(params: {
  mountPoint: MountPoint;
  idleCount: number;
  withItem: boolean;
  remountBeforeIdle: boolean;
}): Promise<void> {
  const listeners = new Set<Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]>();
  const emit = (event: AgentEvent): void => {
    for (const listener of [...listeners]) {
      listener(event);
    }
  };
  const thread = makeThread("thread-mid-turn");
  const threadKey = "codex:thread-mid-turn";
  const turnId = "turn-confirmed-1";
  let latestSession: SessionSnapshot | undefined;

  const desktopApi: DesktopApi = {
    onAgentEvent: (callback) => {
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    },
    readThread: vi.fn(async () => makeIdleReadResponse(thread.id)),
  };

  const view = render(
    <SessionComposerHarness
      desktopApi={desktopApi}
      mountComposer={params.mountPoint === "before-start"}
      onSession={(session) => {
        latestSession = session;
      }}
      thread={thread}
    />,
  );

  // Flush initial thread read before starting the turn.
  await act(async () => {
    await Promise.resolve();
  });

  await act(async () => {
    emit({
      backend: "codex",
      notification: {
        method: "thread/status/changed",
        params: { threadId: thread.id, status: { type: "active", activeFlags: [] } },
      },
    });
    emit({
      backend: "codex",
      notification: {
        method: "turn/started",
        params: {
          threadId: thread.id,
          turnId,
          turn: { id: turnId, status: "inProgress" },
        },
      },
    });
  });

  if (params.mountPoint === "after-turn-started" || params.mountPoint === "remount-mid-turn") {
    view.rerender(
      <SessionComposerHarness
        desktopApi={desktopApi}
        mountComposer
        onSession={(session) => {
          latestSession = session;
        }}
        thread={thread}
      />,
    );
  }

  if (params.withItem) {
    await act(async () => {
      emit({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: thread.id,
            turnId,
            item: {
              id: "cmd-1",
              type: "commandExecution",
              status: "in_progress",
              command: "pnpm test",
            },
          },
        },
      });
    });
  }

  if (params.mountPoint === "after-item-started") {
    view.rerender(
      <SessionComposerHarness
        desktopApi={desktopApi}
        mountComposer
        onSession={(session) => {
          latestSession = session;
        }}
        thread={thread}
      />,
    );
  }

  if (params.mountPoint === "remount-mid-turn" || params.remountBeforeIdle) {
    view.rerender(
      <SessionComposerHarness
        desktopApi={desktopApi}
        mountComposer={false}
        onSession={(session) => {
          latestSession = session;
        }}
        thread={thread}
      />,
    );
    view.rerender(
      <SessionComposerHarness
        desktopApi={desktopApi}
        mountComposer
        onSession={(session) => {
          latestSession = session;
        }}
        thread={thread}
      />,
    );
  }

  expect(latestSession?.activeTurnId).toBe(turnId);
  expect(latestSession?.thinkingThreadKeys[threadKey]).toBe(true);
  expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();

  for (let i = 0; i < params.idleCount; i += 1) {
    await act(async () => {
      emit({
        backend: "codex",
        notification: {
          method: "thread/status/changed",
          params: { threadId: thread.id, status: { type: "idle" } },
        },
      });
    });

    expect(latestSession?.activeTurnId).toBe(turnId);
    expect(latestSession?.thinkingThreadKeys[threadKey]).toBe(true);
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
  }

  if (params.withItem) {
    await act(async () => {
      emit({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: thread.id,
            turnId,
            item: {
              id: "cmd-1",
              type: "commandExecution",
              status: "completed",
              command: "pnpm test",
              aggregatedOutput: "ok",
            },
          },
        },
      });
    });
  }

  await act(async () => {
    emit({
      backend: "codex",
      notification: {
        method: "turn/completed",
        params: {
          threadId: thread.id,
          turnId,
          turn: { id: turnId, status: "completed", output: [] },
        },
      },
    });
  });

  expect(latestSession?.activeTurnId).toBeUndefined();
  expect(latestSession?.thinkingThreadKeys[threadKey]).toBeUndefined();
  expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();

  cleanup();
}

describe("Composer mid-turn mount across premature idle", () => {
  it("retains confirmed thinking across premature idle regardless of when Composer mounts", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          mountPoint: fc.constantFrom<MountPoint>(
            "before-start",
            "after-turn-started",
            "after-item-started",
            "remount-mid-turn",
          ),
          idleCount: fc.integer({ min: 1, max: 3 }),
          withItem: fc.boolean(),
          remountBeforeIdle: fc.boolean(),
        }),
        async (scenario) => {
          await runMidTurnIdleScenario(scenario);
        },
      ),
      { numRuns: 5 },
    );
  });

  it("example: lazy Composer mount after item/started retains thinking across premature idle", async () => {
    await runMidTurnIdleScenario({
      mountPoint: "after-item-started",
      idleCount: 1,
      withItem: true,
      remountBeforeIdle: false,
    });
  });

  it("example: remounting Composer mid-turn retains thinking across repeated premature idle", async () => {
    await runMidTurnIdleScenario({
      mountPoint: "remount-mid-turn",
      idleCount: 2,
      withItem: true,
      remountBeforeIdle: true,
    });
  });

  it("does not schedule a stale-thinking recheck read when idle clears backendReportedActive with no remaining thinking state", async () => {
    vi.useFakeTimers();
    const listeners = new Set<Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]>();
    const emit = (event: AgentEvent): void => {
      for (const listener of [...listeners]) {
        listener(event);
      }
    };
    const thread = makeThread("thread-active-only");
    const threadKey = "codex:thread-active-only";
    const readThread = vi.fn(async () => makeIdleReadResponse(thread.id));
    let latestSession: SessionSnapshot | undefined;

    render(
      <SessionComposerHarness
        desktopApi={{
          onAgentEvent: (callback) => {
            listeners.add(callback);
            return () => {
              listeners.delete(callback);
            };
          },
          readThread,
        }}
        mountComposer={false}
        onSession={(session) => {
          latestSession = session;
        }}
        thread={thread}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(readThread).toHaveBeenCalledTimes(1);

    await act(async () => {
      emit({
        backend: "codex",
        notification: {
          method: "thread/status/changed",
          params: { threadId: thread.id, status: { type: "active", activeFlags: [] } },
        },
      });
    });
    expect(latestSession?.thinkingThreadKeys[threadKey]).toBe(true);

    await act(async () => {
      emit({
        backend: "codex",
        notification: {
          method: "thread/status/changed",
          params: { threadId: thread.id, status: { type: "idle" } },
        },
      });
    });
    expect(latestSession?.thinkingThreadKeys[threadKey]).toBeUndefined();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(readThread).toHaveBeenCalledTimes(1);
  });
});
