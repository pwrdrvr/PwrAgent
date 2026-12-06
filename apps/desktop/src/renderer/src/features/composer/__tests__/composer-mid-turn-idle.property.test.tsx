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

  // Shrunk cross-thread MBT counterexample: switching between two active threads
  // with identical activeTurnId cleared Composer's ref on scope change without
  // re-syncing props.activeTurnId / props.activeTurnConfirmed.
  it("retains Stop and confirmed thinking when switching between two active threads with the same turnId", async () => {
    const listeners = new Set<Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]>();
    const emit = (event: AgentEvent): void => {
      for (const listener of [...listeners]) {
        listener(event);
      }
    };
    const threadA = makeThread("thread-a");
    const threadB = makeThread("thread-b");
    let latestSession: SessionSnapshot | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
      readThread: vi.fn(async ({ threadId }) => ({
        backend: "codex" as const,
        fetchedAt: Date.now(),
        threadId,
        threadStatus: "active" as const,
        replay: {
          entries: [
            {
              type: "message" as const,
              id: `${threadId}-user`,
              role: "user" as const,
              text: "Work",
              turn: { id: "turn-1", status: "in_progress" as const, startedAt: 1_000 },
            },
          ],
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      })),
    };

    const view = render(
      <SessionComposerHarness
        desktopApi={desktopApi}
        mountComposer
        onSession={(session) => {
          latestSession = session;
        }}
        thread={threadA}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      emit({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: threadA.id, turnId: "turn-1", turn: { id: "turn-1", status: "inProgress" } },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: threadB.id, turnId: "turn-1", turn: { id: "turn-1", status: "inProgress" } },
        },
      });
    });
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();

    // Switch Composer to Thread B which has the same confirmed activeTurnId ("turn-1").
    view.rerender(
      <SessionComposerHarness
        desktopApi={desktopApi}
        mountComposer
        onSession={(session) => {
          latestSession = session;
        }}
        thread={threadB}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(latestSession?.activeTurnId).toBe("turn-1");
    expect(latestSession?.activeTurnConfirmed).toBe(true);
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();

    // Premature idle on Thread B must still be ignored after the switch.
    await act(async () => {
      emit({
        backend: "codex",
        notification: {
          method: "thread/status/changed",
          params: { threadId: threadB.id, status: { type: "idle" } },
        },
      });
    });
    expect(latestSession?.activeTurnId).toBe("turn-1");
    expect(latestSession?.thinkingThreadKeys["codex:thread-b"]).toBe(true);
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
  });

  // Scaling work-budget regression: repeated active/idle bursts on a thread with
  // settled history must trigger zero extra readThread calls and zero entries array rewrites.
  it("keeps active/idle status bursts O(1) with zero extra reads and stable entries identity", async () => {
    vi.useFakeTimers();
    const listeners = new Set<Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]>();
    const emit = (event: AgentEvent): void => {
      for (const listener of [...listeners]) {
        listener(event);
      }
    };
    const thread = makeThread("thread-burst-scale");
    const historyEntries = Array.from({ length: 100 }, (_, index) => ({
      type: "message" as const,
      id: `hist-${index}`,
      role: (index % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      text: `Message ${index}`,
      turn: { id: `turn-hist-${Math.floor(index / 2)}`, status: "completed" as const },
    }));
    const readThread = vi.fn(async () => ({
      backend: "codex" as const,
      fetchedAt: Date.now(),
      threadId: thread.id,
      threadStatus: "idle" as const,
      replay: {
        entries: historyEntries,
        messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    }));

    let latestSession: SessionSnapshot | undefined;
    let previousEntries: unknown;
    let entryIdentityChanges = 0;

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
        mountComposer
        onSession={(session) => {
          latestSession = session;
          if (previousEntries !== undefined && previousEntries !== session.entries) {
            entryIdentityChanges += 1;
          }
          previousEntries = session.entries;
        }}
        thread={thread}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(readThread).toHaveBeenCalledTimes(1);
    entryIdentityChanges = 0;
    previousEntries = latestSession?.entries;

    for (let burst = 0; burst < 40; burst += 1) {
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
            method: "thread/status/changed",
            params: { threadId: thread.id, status: { type: "idle" } },
          },
        });
      });
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    expect(readThread).toHaveBeenCalledTimes(1);
    expect(entryIdentityChanges).toBe(0);
  });
});
