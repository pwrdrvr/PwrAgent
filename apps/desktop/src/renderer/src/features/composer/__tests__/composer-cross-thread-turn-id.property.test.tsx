import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import fc from "fast-check";
import { useCallback, useMemo, useState, type ComponentProps } from "react";
import { beforeEach, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  AgentEvent,
  CompactThreadResponse,
  InterruptTurnResponse,
  ReleaseQueuedTurnResponse,
  StartTurnResponse,
  SteerTurnRequest,
  SteerTurnResponse,
} from "@pwragent/shared/contracts/agent";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { AppServerReadThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "../../../lib/desktop-api";
import { useThreadSessionState } from "../../../lib/useThreadSessionState";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import { Composer as ProductionComposer } from "../Composer";
import { buildThreadComposerScopeKey, useComposerDraftStore } from "../useComposerDraftStore";
import { setFollowUpBehaviorForTests } from "../../../test/follow-up-behavior";

// The operator chose Queue, so the accelerator steers.
beforeEach(() => setFollowUpBehaviorForTests("queue"));

function Composer(props: ComponentProps<typeof ProductionComposer>) {
  const desktopApi = useMemo<DesktopApi>(() => ({
    ...props.desktopApi,
    getNavigationQueryPage: async (request) => navigationQueryFixture(request, props),
  }), [props.desktopApi]);
  return <ProductionComposer {...props} desktopApi={desktopApi} />;
}

beforeAll(() => {
  const rect = { bottom: 0, height: 0, left: 0, right: 0, toJSON: () => ({}), top: 0, width: 0, x: 0, y: 0 } as DOMRect;
  const text = Text.prototype as Text & { getClientRects?: () => DOMRect[]; getBoundingClientRect?: () => DOMRect };
  text.getClientRects ??= () => [];
  text.getBoundingClientRect ??= () => rect;
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => rect;
});

function makeBackends(): BackendSummary[] {
  return [
    {
      kind: "claude",
      label: "Claude",
      available: true,
      methods: ["turn/start", "turn/steer", "turn/interrupt"],
      capabilities: {
        listThreads: true,
        createThread: true,
        resumeThread: true,
        renameThread: false,
        readThread: true,
        startTurn: true,
        interruptTurn: true,
        steerTurn: true,
        transcriptPagination: true,
        toolUse: false,
        approvalRequests: true,
        multiDirectoryThreads: true,
      },
      executionModes: [{ mode: "full-access", label: "Full Access", available: true, isDefault: true }],
    },
    {
      kind: "codex",
      label: "Codex",
      available: true,
      methods: ["turn/start", "turn/steer", "turn/interrupt", "thread/compact/start"],
      capabilities: {
        listThreads: true,
        createThread: true,
        resumeThread: true,
        renameThread: false,
        readThread: true,
        startTurn: true,
        interruptTurn: true,
        steerTurn: true,
        transcriptPagination: true,
        toolUse: false,
        approvalRequests: true,
        multiDirectoryThreads: true,
      },
      executionModes: [{ mode: "full-access", label: "Full Access", available: true, isDefault: true }],
    },
    {
      kind: "acp:antigravity",
      label: "Antigravity",
      available: true,
      methods: ["turn/start", "turn/steer", "turn/interrupt"],
      capabilities: {
        listThreads: true,
        createThread: true,
        resumeThread: true,
        renameThread: false,
        readThread: true,
        startTurn: true,
        interruptTurn: true,
        steerTurn: true,
        transcriptPagination: true,
        toolUse: false,
        approvalRequests: true,
        multiDirectoryThreads: true,
      },
      executionModes: [{ mode: "full-access", label: "Full Access", available: true, isDefault: true }],
    },
  ];
}

function makeThread(
  source: "claude" | "codex" | "acp:antigravity",
  id: string,
  title: string,
): NavigationThreadSummary {
  return {
    id,
    title,
    titleSource: "explicit",
    source,
    executionMode: "full-access",
    linkedDirectories: [],
    inbox: { inInbox: false },
  };
}

type SessionHarnessState = {
  activeTurnId?: string;
  pendingStatusText?: string;
};

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type AsyncOperationKind =
  | "startTurn-resolve"
  | "startTurn-reject"
  | "compact-resolve"
  | "compact-reject"
  | "interrupt-stale-reject"
  | "release-queued-resolve";

async function runCrossThreadSwitchScenario(params: {
  operation: AsyncOperationKind;
  threadATurnId: string;
  threadBTurnId: string;
  steerText: string;
}) {
  const backends = makeBackends();
  const threadA = makeThread(
    params.operation.startsWith("compact") ? "codex" : "claude",
    "thread-a",
    "Thread A",
  );
  const threadB = makeThread("acp:antigravity", "thread-b", "Thread B");
  const startTurnDeferred = createDeferred<StartTurnResponse>();
  const compactDeferred = createDeferred<CompactThreadResponse>();
  const interruptDeferred = createDeferred<InterruptTurnResponse>();
  const releaseQueuedDeferred = createDeferred<ReleaseQueuedTurnResponse>();

  const steerRequests: SteerTurnRequest[] = [];
  const startTurn = vi.fn(() => startTurnDeferred.promise);
  const compactThread = vi.fn(() => compactDeferred.promise);
  const interruptTurn = vi.fn(() => interruptDeferred.promise);
  const releaseQueuedTurn = vi.fn(() => releaseQueuedDeferred.promise);
  const steerTurn = vi.fn(async (request: SteerTurnRequest): Promise<SteerTurnResponse> => {
    steerRequests.push(request);
    return {
      backend: request.backend,
      threadId: request.threadId,
      turnId: request.expectedTurnId,
      disposition: "steered",
    };
  });

  const { result: storeHook } = renderHook(() => useComposerDraftStore());
  const store = storeHook.current;
  const scopeA = buildThreadComposerScopeKey(threadA.source, threadA.id);
  if (params.operation === "release-queued-resolve") {
    store.setQueuedTurns(scopeA, [
      {
        id: "held-a",
        text: "Retry on Thread A",
        imageAttachments: [],
        fileAttachments: [],
        queueEntryId: "queue-entry-a",
        manualReleaseRequired: true,
        holdReason: "Held for retry",
      },
    ]);
  }

  const sessionsByKey = new Map<string, SessionHarnessState>([
    [`${threadA.source}:${threadA.id}`, {
      activeTurnId: params.operation === "interrupt-stale-reject" ? params.threadATurnId : undefined,
    }],
    [`${threadB.source}:${threadB.id}`, {
      activeTurnId: params.threadBTurnId,
    }],
  ]);
  const activeTurnUpdatesByKey = new Map<string, Array<string | undefined>>();
  const pendingStatusUpdatesByKey = new Map<string, Array<string | undefined>>();

  let switchToThreadB!: () => void;

  function Harness() {
    const [selectedThread, setSelectedThread] = useState<NavigationThreadSummary>(threadA);
    const [, setVersion] = useState(0);
    switchToThreadB = () => setSelectedThread(threadB);
    const threadKey = `${selectedThread.source}:${selectedThread.id}`;
    const session = sessionsByKey.get(threadKey) ?? {};

    const onActiveTurnIdChange = useCallback((
      turnId?: string,
      options?: { expectedTurnId?: string; onlyIfUnconfirmed?: boolean; clearPendingStatus?: boolean },
    ) => {
      const current = sessionsByKey.get(threadKey) ?? {};
      if (turnId === undefined && options?.expectedTurnId !== undefined && current.activeTurnId !== options.expectedTurnId) {
        return;
      }
      sessionsByKey.set(threadKey, {
        ...current,
        activeTurnId: turnId,
        ...(turnId === undefined && options?.clearPendingStatus ? { pendingStatusText: undefined } : {}),
      });
      const list = activeTurnUpdatesByKey.get(threadKey) ?? [];
      list.push(turnId);
      activeTurnUpdatesByKey.set(threadKey, list);
      setVersion((v) => v + 1);
    }, [threadKey]);

    const onPendingStatusChange = useCallback((status?: string) => {
      const current = sessionsByKey.get(threadKey) ?? {};
      sessionsByKey.set(threadKey, { ...current, pendingStatusText: status });
      const list = pendingStatusUpdatesByKey.get(threadKey) ?? [];
      list.push(status);
      pendingStatusUpdatesByKey.set(threadKey, list);
      setVersion((v) => v + 1);
    }, [threadKey]);

    const desktopApi = useMemo<DesktopApi>(() => ({
      startTurn,
      compactThread,
      interruptTurn,
      releaseQueuedTurn,
      steerTurn,
      onAgentEvent: () => () => undefined,
    }), []);

    return (
      <Composer
        activeTurnId={session.activeTurnId}
        activeTurnConfirmed={Boolean(session.activeTurnId)}
        backends={backends}
        desktopApi={desktopApi}
        disabled={false}
        draftStore={store}
        onActiveTurnIdChange={onActiveTurnIdChange}
        onPendingStatusChange={onPendingStatusChange}
        providerCommands={[
          {
            name: "compact",
            description: "Compact this thread's context.",
            backend: "codex",
            scope: "backend",
            source: "provider",
          },
        ]}
        skills={[]}
        thread={selectedThread}
      />
    );
  }

  try {
    render(<Harness />);

    if (params.operation === "startTurn-resolve" || params.operation === "startTurn-reject") {
      fireEvent.change(screen.getByLabelText("Reply"), { target: { value: "continue" } });
      await act(async () => {
        fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter", metaKey: true });
      });
      expect(startTurn).toHaveBeenCalledOnce();
    } else if (params.operation === "compact-resolve" || params.operation === "compact-reject") {
      fireEvent.change(screen.getByLabelText("Reply"), { target: { value: "/compact" } });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(compactThread).toHaveBeenCalledOnce();
    } else if (params.operation === "interrupt-stale-reject") {
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Stop" }));
      });
      expect(interruptTurn).toHaveBeenCalledOnce();
    } else if (params.operation === "release-queued-resolve") {
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      });
      expect(releaseQueuedTurn).toHaveBeenCalledOnce();
    }

    // Operator switches to Thread B (which already has its own active turn)
    // while Thread A's IPC call is still in flight.
    await act(async () => {
      switchToThreadB();
    });
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();

    // Thread A's in-flight IPC now settles while Thread B is visible.
    await act(async () => {
      if (params.operation === "startTurn-resolve") {
        startTurnDeferred.resolve({
          backend: threadA.source,
          threadId: threadA.id,
          turnId: params.threadATurnId,
        });
      } else if (params.operation === "startTurn-reject") {
        startTurnDeferred.reject(new Error("Thread A start failed"));
      } else if (params.operation === "compact-resolve") {
        compactDeferred.resolve({
          backend: "codex",
          threadId: threadA.id,
          turnId: params.threadATurnId,
        });
      } else if (params.operation === "compact-reject") {
        compactDeferred.reject(new Error("Thread A compact failed"));
      } else if (params.operation === "interrupt-stale-reject") {
        interruptDeferred.reject(new Error("Thread thread-a has no active turn to interrupt"));
      } else if (params.operation === "release-queued-resolve") {
        releaseQueuedDeferred.resolve({
          queueEntryId: "queue-entry-a",
          disposition: "started",
          turnId: params.threadATurnId,
        });
      }
      await Promise.resolve();
      await Promise.resolve();
    });

    // Thread B must still have its own Stop button and clean draft/error state.
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
    expect(screen.queryByText("Thread A start failed")).not.toBeInTheDocument();
    expect(screen.queryByText("Thread A compact failed")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Reply")).toHaveValue("");

    // Steering Thread B must target Thread B's own turn ID, never Thread A's.
    fireEvent.change(screen.getByLabelText("Reply"), { target: { value: params.steerText } });
    await act(async () => {
      fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter", metaKey: true });
    });

    expect(steerTurn).toHaveBeenCalledOnce();
    expect(steerRequests[0]).toMatchObject({
      backend: "acp:antigravity",
      threadId: "thread-b",
      expectedTurnId: params.threadBTurnId,
    });

    const threadAKey = `${threadA.source}:${threadA.id}`;
    if (
      params.operation === "startTurn-resolve"
      || params.operation === "compact-resolve"
      || params.operation === "release-queued-resolve"
    ) {
      expect(sessionsByKey.get(threadAKey)?.activeTurnId).toBe(params.threadATurnId);
    } else {
      expect(sessionsByKey.get(threadAKey)?.activeTurnId).toBeUndefined();
      expect(sessionsByKey.get(threadAKey)?.pendingStatusText).toBeUndefined();
    }
  } finally {
    cleanup();
  }
}

describe("composer cross-thread active turn isolation", () => {
  it("does not overwrite the visible thread's activeTurnId when a previous thread's startTurn resolves after switching", async () => {
    await runCrossThreadSwitchScenario({
      operation: "startTurn-resolve",
      threadATurnId: "21f9998f-a989-4b9c-9bc8-1b37accec3a5",
      threadBTurnId: "pending:thread-b:1798168064887",
      steerText: "I stopped both threads and moved the model over.",
    });
  });

  it("does not clear the visible thread's activeTurnId or leak sendError when a previous thread's startTurn fails after switching", async () => {
    await runCrossThreadSwitchScenario({
      operation: "startTurn-reject",
      threadATurnId: "claude-turn-a",
      threadBTurnId: "pending:thread-b:2",
      steerText: "Keep working on thread B",
    });
  });

  it("does not overwrite the visible thread's draft or activeTurnId when a previous thread's compactThread settles after switching", async () => {
    await runCrossThreadSwitchScenario({
      operation: "compact-reject",
      threadATurnId: "compact:thread-a",
      threadBTurnId: "pending:thread-b:3",
      steerText: "Steer thread B after failed compact on A",
    });
  });

  it("does not clear the visible thread's activeTurnId when a previous thread's interruptTurn fails as stale after switching", async () => {
    await runCrossThreadSwitchScenario({
      operation: "interrupt-stale-reject",
      threadATurnId: "claude-turn-a",
      threadBTurnId: "pending:thread-b:4",
      steerText: "Steer thread B after stale stop on A",
    });
  });

  it("preserves Thinking status and unblocks further steers when a held steer response arrives while a turn is active", async () => {
    const backends = makeBackends();
    const thread = makeThread("acp:antigravity", "thread-held", "Held steer thread");
    const onPendingStatusChange = vi.fn();
    const listeners = new Set<(event: AgentEvent) => void>();
    let callCount = 0;
    const steerTurn = vi.fn(async (request: SteerTurnRequest): Promise<SteerTurnResponse> => {
      callCount += 1;
      if (callCount === 1) {
        return {
          backend: request.backend,
          threadId: request.threadId,
          turnId: request.expectedTurnId,
          disposition: "held",
          holdReason: "Held by owner",
          scheduledAction: {
            id: "scheduled-action:steer:held-1",
            backend: request.backend,
            threadId: request.threadId,
            kind: "turn",
            origin: "desktop",
            status: "held",
            scheduledFor: Date.now(),
            displayText: request.fallback?.displayText ?? "",
            turn: request.fallback?.turn,
            manualReleaseRequired: true,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        };
      }
      return {
        backend: request.backend,
        threadId: request.threadId,
        turnId: request.expectedTurnId,
        disposition: "steered",
      };
    });
    const { result: storeHook } = renderHook(() => useComposerDraftStore());

    try {
      render(
        <Composer
          activeTurnId="pending:thread-held:1"
          activeTurnConfirmed={true}
          backends={backends}
          desktopApi={{
            steerTurn,
            onAgentEvent: (listener) => {
              listeners.add(listener);
              return () => {
                listeners.delete(listener);
              };
            },
          }}
          disabled={false}
          draftStore={storeHook.current}
          onPendingStatusChange={onPendingStatusChange}
          skills={[]}
          thread={thread}
        />,
      );

      fireEvent.change(screen.getByLabelText("Reply"), { target: { value: "First steer" } });
      await act(async () => {
        fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter", metaKey: true });
      });

      expect(steerTurn).toHaveBeenCalledTimes(1);
      expect(onPendingStatusChange).toHaveBeenLastCalledWith("Thinking");

      // A follow-up steer on the still-running turn must not be blocked by a
      // stuck steeringRequestIdRef from the held response.
      fireEvent.change(screen.getByLabelText("Reply"), { target: { value: "Second steer" } });
      await act(async () => {
        fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter", metaKey: true });
      });

      expect(steerTurn).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
    }
  });

  it("keeps the visible thread's activeTurnId isolated across every in-flight previous-thread operation", async () => {
    const safeTextArb = fc
      .string({
        unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789 "),
        minLength: 3,
        maxLength: 16,
      })
      .map((value) => `Steer ${value.trim() || "now"}`);

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<AsyncOperationKind>(
          "startTurn-resolve",
          "startTurn-reject",
          "compact-resolve",
          "compact-reject",
          "interrupt-stale-reject",
          "release-queued-resolve",
        ),
        fc.integer({ min: 1, max: 9999 }),
        fc.integer({ min: 1, max: 9999 }),
        safeTextArb,
        async (operation, aId, bId, steerText) => {
          await runCrossThreadSwitchScenario({
            operation,
            threadATurnId: `turn-a-${aId}`,
            threadBTurnId: `pending:thread-b:${bId}`,
            steerText,
          });
        },
      ),
      { numRuns: 5 },
    );
  });

  it("does not wipe the visible thread's draft or leak errors when /lock settles after switching", async () => {
    const backends = makeBackends();
    const threadA = makeThread("claude", "thread-lock-a", "Lock A");
    const threadB = makeThread("acp:antigravity", "thread-lock-b", "Lock B");
    const lockDeferred = createDeferred<void>();
    const onLockThread = vi.fn(() => lockDeferred.promise);
    const { result: storeHook } = renderHook(() => useComposerDraftStore());
    let switchToB!: () => void;

    function LockHarness() {
      const [selected, setSelected] = useState<NavigationThreadSummary>(threadA);
      switchToB = () => setSelected(threadB);
      const desktopApi = useMemo<DesktopApi>(() => ({
        onAgentEvent: () => () => undefined,
      }), []);
      return (
        <Composer
          activeTurnId={selected.id === threadB.id ? "pending:lock-b:1" : undefined}
          activeTurnConfirmed={selected.id === threadB.id}
          backends={backends}
          desktopApi={desktopApi}
          disabled={false}
          draftStore={storeHook.current}
          onLockThread={onLockThread}
          skills={[]}
          thread={selected}
        />
      );
    }

    try {
      render(<LockHarness />);
      fireEvent.change(screen.getByLabelText("Reply"), { target: { value: "/lock hold this" } });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(onLockThread).toHaveBeenCalledWith("hold this");

      await act(async () => {
        switchToB();
      });
      fireEvent.change(screen.getByLabelText("Reply"), { target: { value: "Draft in B" } });

      await act(async () => {
        lockDeferred.resolve(undefined);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByLabelText("Reply")).toHaveValue("Draft in B");
    } finally {
      cleanup();
    }
  });

  it("does not wipe a newer active turn when stopTurn catches a stale-interrupt error for an earlier turn", async () => {
    const backends = makeBackends();
    const threadA = makeThread("claude", "thread-stop-a", "Stop A");
    const listeners = new Set<(event: AgentEvent) => void>();
    const emit = (event: AgentEvent) => {
      for (const listener of [...listeners]) listener(event);
    };
    const interruptDeferred = createDeferred<InterruptTurnResponse>();
    const interruptTurn = vi.fn(() => interruptDeferred.promise);
    const steerRequests: SteerTurnRequest[] = [];
    const steerTurn = vi.fn(async (request: SteerTurnRequest): Promise<SteerTurnResponse> => {
      steerRequests.push(request);
      return { backend: request.backend, threadId: request.threadId, turnId: request.expectedTurnId, disposition: "steered" };
    });
    const readThread = vi.fn(async (): Promise<AppServerReadThreadResponse> => ({
      backend: "claude",
      fetchedAt: Date.now(),
      threadId: threadA.id,
      threadStatus: "active",
      replay: { entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
    }));
    const { result: storeHook } = renderHook(() => useComposerDraftStore());
    let latestSession: ReturnType<typeof useThreadSessionState> | undefined;

    function StopRaceHarness() {
      const desktopApi = useMemo<DesktopApi>(() => ({
        interruptTurn,
        steerTurn,
        readThread,
        onAgentEvent: (listener) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      }), []);
      const session = useThreadSessionState({ desktopApi, thread: threadA });
      latestSession = session;
      return (
        <Composer
          activeTurnId={session.activeTurnId}
          activeTurnConfirmed={session.activeTurnConfirmed}
          backends={backends}
          desktopApi={desktopApi}
          disabled={false}
          draftStore={storeHook.current}
          onActiveTurnIdChange={session.setActiveTurnId}
          onPendingStatusChange={session.setPendingStatusText}
          skills={[]}
          thread={threadA}
        />
      );
    }

    try {
      render(<StopRaceHarness />);
      await act(async () => {
        emit({
          backend: "claude",
          notification: {
            method: "turn/started",
            params: { threadId: threadA.id, turnId: "turn-1", turn: { id: "turn-1", status: "in_progress" } },
          },
        });
      });
      expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Stop" }));
      });
      expect(interruptTurn).toHaveBeenCalledOnce();

      // turn-1 completes and a follow-up turn-2 starts before interruptTurn rejects as stale.
      await act(async () => {
        emit({
          backend: "claude",
          notification: {
            method: "turn/completed",
            params: { threadId: threadA.id, turnId: "turn-1", turn: { id: "turn-1", status: "completed", output: [] } },
          },
        });
        emit({
          backend: "claude",
          notification: {
            method: "turn/started",
            params: { threadId: threadA.id, turnId: "turn-2", turn: { id: "turn-2", status: "in_progress" } },
          },
        });
      });

      await act(async () => {
        interruptDeferred.reject(new Error("Thread thread-stop-a has no active turn to interrupt"));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(latestSession?.activeTurnId).toBe("turn-2");
      expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();

      fireEvent.change(screen.getByLabelText("Reply"), { target: { value: "Steer turn 2" } });
      await act(async () => {
        fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter", metaKey: true });
      });
      expect(steerRequests[0]?.expectedTurnId).toBe("turn-2");
    } finally {
      cleanup();
    }
  });

  it("does not leave an unfocused thread stuck Thinking when releaseQueuedTurn resolves after turn/completed", async () => {
    const backends = makeBackends();
    const threadA = makeThread("claude", "thread-release-a", "Release A");
    const threadB = makeThread("acp:antigravity", "thread-release-b", "Release B");
    const listeners = new Set<(event: AgentEvent) => void>();
    const emit = (event: AgentEvent) => {
      for (const listener of [...listeners]) listener(event);
    };
    const releaseDeferred = createDeferred<ReleaseQueuedTurnResponse>();
    const releaseQueuedTurn = vi.fn(() => releaseDeferred.promise);
    const readThread = vi.fn(async (req: { backend?: string; threadId: string }): Promise<AppServerReadThreadResponse> => {
      // Keep the read pending on return to Thread A so a stale pendingStatusText
      // from releaseQueuedTurn cannot be masked by an instant idle read.
      if (req.threadId === threadA.id) {
        return await new Promise<AppServerReadThreadResponse>(() => undefined);
      }
      return {
        backend: (req.backend ?? "acp:antigravity") as AppServerReadThreadResponse["backend"],
        fetchedAt: Date.now(),
        threadId: req.threadId,
        threadStatus: "idle",
        replay: { entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
      };
    });
    const { result: storeHook } = renderHook(() => useComposerDraftStore());
    const store = storeHook.current;
    store.setQueuedTurns(buildThreadComposerScopeKey(threadA.source, threadA.id), [
      {
        id: "held-release-a",
        text: "Retry me",
        imageAttachments: [],
        fileAttachments: [],
        queueEntryId: "queue-release-a",
        manualReleaseRequired: true,
        holdReason: "Held for retry",
      },
    ]);

    let switchThread!: (next: NavigationThreadSummary) => void;
    let latestSession: ReturnType<typeof useThreadSessionState> | undefined;

    function ReleaseRaceHarness() {
      const [selected, setSelected] = useState<NavigationThreadSummary>(threadA);
      switchThread = setSelected;
      const desktopApi = useMemo<DesktopApi>(() => ({
        releaseQueuedTurn,
        readThread,
        onAgentEvent: (listener) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      }), []);
      const session = useThreadSessionState({ desktopApi, thread: selected });
      latestSession = session;
      return (
        <Composer
          activeTurnId={session.activeTurnId}
          activeTurnConfirmed={session.activeTurnConfirmed}
          backends={backends}
          desktopApi={desktopApi}
          disabled={false}
          draftStore={store}
          onActiveTurnIdChange={session.setActiveTurnId}
          onPendingStatusChange={session.setPendingStatusText}
          skills={[]}
          thread={selected}
        />
      );
    }

    try {
      render(<ReleaseRaceHarness />);
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      });
      expect(releaseQueuedTurn).toHaveBeenCalledOnce();

      await act(async () => {
        switchThread(threadB);
      });

      // Thread A starts and completes while user is on Thread B.
      await act(async () => {
        emit({
          backend: "claude",
          notification: {
            method: "turn/started",
            params: { threadId: threadA.id, turnId: "released-turn-1", turn: { id: "released-turn-1", status: "in_progress" } },
          },
        });
        emit({
          backend: "claude",
          notification: {
            method: "turn/completed",
            params: { threadId: threadA.id, turnId: "released-turn-1", turn: { id: "released-turn-1", status: "completed", output: [] } },
          },
        });
      });

      // Now the RPC response arrives late while still on Thread B.
      await act(async () => {
        releaseDeferred.resolve({
          queueEntryId: "queue-release-a",
          disposition: "started",
          turnId: "released-turn-1",
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      // Return to Thread A: it must be idle, not stuck with activeTurnId or "Thinking".
      await act(async () => {
        switchThread(threadA);
      });
      expect(latestSession?.activeTurnId).toBeUndefined();
      expect(latestSession?.pendingStatusText).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it("does not wipe a confirmed active turn when an earlier startTurn rejects", async () => {
    const backends = makeBackends();
    const threadA = makeThread("claude", "thread-confirmed-a", "Confirmed A");
    const listeners = new Set<(event: AgentEvent) => void>();
    const emit = (event: AgentEvent) => {
      for (const listener of [...listeners]) listener(event);
    };
    const startDeferred = createDeferred<StartTurnResponse>();
    const startTurn = vi.fn(() => startDeferred.promise);
    const readThread = vi.fn(async (): Promise<AppServerReadThreadResponse> => ({
      backend: "claude",
      fetchedAt: Date.now(),
      threadId: threadA.id,
      threadStatus: "active",
      replay: { entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
    }));
    const { result: storeHook } = renderHook(() => useComposerDraftStore());
    let latestSession: ReturnType<typeof useThreadSessionState> | undefined;

    function ConfirmedTurnRaceHarness() {
      const desktopApi = useMemo<DesktopApi>(() => ({
        startTurn,
        readThread,
        onAgentEvent: (listener) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      }), []);
      const session = useThreadSessionState({ desktopApi, thread: threadA });
      latestSession = session;
      return (
        <Composer
          activeTurnId={session.activeTurnId}
          activeTurnConfirmed={session.activeTurnConfirmed}
          backends={backends}
          desktopApi={desktopApi}
          disabled={false}
          draftStore={storeHook.current}
          onActiveTurnIdChange={session.setActiveTurnId}
          onPendingStatusChange={session.setPendingStatusText}
          skills={[]}
          thread={threadA}
        />
      );
    }

    try {
      render(<ConfirmedTurnRaceHarness />);
      fireEvent.change(screen.getByLabelText("Reply"), { target: { value: "First attempt" } });
      await act(async () => {
        fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter", metaKey: true });
      });
      expect(startTurn).toHaveBeenCalledOnce();

      // Another actor (e.g. CONTINUE AFTER) starts a confirmed turn on Thread A.
      await act(async () => {
        emit({
          backend: "claude",
          notification: {
            method: "turn/started",
            params: { threadId: threadA.id, turnId: "confirmed-turn-2", turn: { id: "confirmed-turn-2", status: "in_progress" } },
          },
        });
      });
      expect(latestSession?.activeTurnId).toBe("confirmed-turn-2");

      // Original startTurn rejects; the confirmed turn must survive.
      await act(async () => {
        startDeferred.reject(new Error("Turn already running"));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(latestSession?.activeTurnId).toBe("confirmed-turn-2");
      expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
    } finally {
      cleanup();
    }
  });

  it("scales linearly across N interleaved cross-thread switches with out-of-order startTurn completions", async () => {
    const backends = makeBackends();
    const runSeries = async (count: number) => {
      const threads = Array.from({ length: count + 1 }, (_, index) =>
        makeThread(index === count ? "acp:antigravity" : "claude", `scale-thread-${index}`, `Thread ${index}`),
      );
      const targetThread = threads[count]!;
      const deferreds = new Map<string, Deferred<StartTurnResponse>>();
      const startTurn = vi.fn((req: { threadId: string }) => {
        const deferred = createDeferred<StartTurnResponse>();
        deferreds.set(req.threadId, deferred);
        return deferred.promise;
      });
      const steerRequests: SteerTurnRequest[] = [];
      const steerTurn = vi.fn(async (req: SteerTurnRequest): Promise<SteerTurnResponse> => {
        steerRequests.push(req);
        return { backend: req.backend, threadId: req.threadId, turnId: req.expectedTurnId, disposition: "steered" };
      });
      let activeTurnUpdates = 0;
      const sessions = new Map<string, string | undefined>([[targetThread.id, "target-turn-live"]]);
      let selectThread!: (next: NavigationThreadSummary) => void;
      const { result: storeHook } = renderHook(() => useComposerDraftStore());

      function ScaleHarness() {
        const [selected, setSelected] = useState<NavigationThreadSummary>(threads[0]!);
        selectThread = setSelected;
        const threadId = selected.id;
        const onActiveTurnIdChange = useCallback((turnId?: string) => {
          activeTurnUpdates += 1;
          sessions.set(threadId, turnId);
        }, [threadId]);
        const desktopApi = useMemo<DesktopApi>(() => ({
          startTurn,
          steerTurn,
          onAgentEvent: () => () => undefined,
        }), []);
        return (
          <Composer
            activeTurnId={sessions.get(threadId)}
            activeTurnConfirmed={Boolean(sessions.get(threadId))}
            backends={backends}
            desktopApi={desktopApi}
            disabled={false}
            draftStore={storeHook.current}
            onActiveTurnIdChange={onActiveTurnIdChange}
            skills={[]}
            thread={selected}
          />
        );
      }

      try {
        render(<ScaleHarness />);
        for (let i = 0; i < count; i += 1) {
          await act(async () => {
            selectThread(threads[i]!);
          });
          fireEvent.change(screen.getByLabelText("Reply"), { target: { value: `msg ${i}` } });
          await act(async () => {
            fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter", metaKey: true });
          });
        }
        await act(async () => {
          selectThread(targetThread);
        });
        // Resolve all N earlier threads' startTurn RPCs in reverse order while viewing targetThread.
        await act(async () => {
          for (let i = count - 1; i >= 0; i -= 1) {
            deferreds.get(threads[i]!.id)?.resolve({
              backend: "claude",
              threadId: threads[i]!.id,
              turnId: `stale-turn-${i}`,
            });
          }
          await Promise.resolve();
          await Promise.resolve();
        });
        fireEvent.change(screen.getByLabelText("Reply"), { target: { value: "Steer target" } });
        await act(async () => {
          fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter", metaKey: true });
        });
        expect(steerRequests).toHaveLength(1);
        expect(steerRequests[0]?.expectedTurnId).toBe("target-turn-live");
        return { activeTurnUpdates };
      } finally {
        cleanup();
      }
    };

    const small = await runSeries(6);
    const large = await runSeries(12);
    expect(small.activeTurnUpdates).toBe(6);
    expect(large.activeTurnUpdates).toBe(12);
  });

  it("DST: preserves active turn invariants under fc.scheduler interleavings of RPCs, lifecycle events, and switches", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.boolean(),
        fc.boolean(),
        async (scheduler, startResolves, completeBeforeResolve) => {
          const backends = makeBackends();
          const threadA = makeThread("claude", "dst-a", "DST A");
          const threadB = makeThread("acp:antigravity", "dst-b", "DST B");
          const listeners = new Set<(event: AgentEvent) => void>();
          const emit = (event: AgentEvent) => {
            for (const listener of [...listeners]) listener(event);
          };
          const steerRequests: SteerTurnRequest[] = [];
          const startTurn = vi.fn(() =>
            scheduler.schedule(Promise.resolve(), "startTurn(A)").then(() => {
              if (!startResolves) {
                throw new Error("DST start failure");
              }
              return {
                backend: "claude" as const,
                threadId: threadA.id,
                turnId: "dst-turn-a",
              };
            }),
          );
          const steerTurn = vi.fn(async (req: SteerTurnRequest): Promise<SteerTurnResponse> => {
            steerRequests.push(req);
            return { backend: req.backend, threadId: req.threadId, turnId: req.expectedTurnId, disposition: "steered" };
          });
          const readThread = vi.fn((req: { backend?: string; threadId: string }): Promise<AppServerReadThreadResponse> =>
            scheduler.schedule(
              Promise.resolve<AppServerReadThreadResponse>({
                backend: (req.backend ?? "claude") as AppServerReadThreadResponse["backend"],
                fetchedAt: Date.now(),
                threadId: req.threadId,
                threadStatus: req.threadId === threadB.id ? "active" : "idle",
                replay: { entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
              }),
              `readThread(${req.threadId})`,
            ),
          );
          const { result: storeHook } = renderHook(() => useComposerDraftStore());
          let selectThread!: (next: NavigationThreadSummary) => void;
          let latestSession: ReturnType<typeof useThreadSessionState> | undefined;

          function DstHarness() {
            const [selected, setSelected] = useState<NavigationThreadSummary>(threadA);
            selectThread = setSelected;
            const desktopApi = useMemo<DesktopApi>(() => ({
              startTurn,
              steerTurn,
              readThread,
              onAgentEvent: (listener) => {
                listeners.add(listener);
                return () => { listeners.delete(listener); };
              },
            }), []);
            const session = useThreadSessionState({ desktopApi, thread: selected });
            latestSession = session;
            return (
              <Composer
                activeTurnId={session.activeTurnId}
                activeTurnConfirmed={session.activeTurnConfirmed}
                backends={backends}
                desktopApi={desktopApi}
                disabled={false}
                draftStore={storeHook.current}
                onActiveTurnIdChange={session.setActiveTurnId}
                onPendingStatusChange={session.setPendingStatusText}
                skills={[]}
                thread={selected}
              />
            );
          }

          try {
            render(<DstHarness />);
            await act(async () => {
              emit({
                backend: "acp:antigravity",
                notification: {
                  method: "turn/started",
                  params: { threadId: threadB.id, turnId: "dst-turn-b", turn: { id: "dst-turn-b", status: "in_progress" } },
                },
              });
            });

            fireEvent.change(screen.getByLabelText("Reply"), { target: { value: "Hello A" } });
            await act(async () => {
              fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter", metaKey: true });
            });

            // Schedule switching to Thread B and optional early completion of Thread A.
            void scheduler.schedule(Promise.resolve(), "switchTo(B)").then(() => {
              selectThread(threadB);
            });

            if (completeBeforeResolve && startResolves) {
              void scheduler.schedule(Promise.resolve(), "lifecycle(A)").then(() => {
                emit({
                  backend: "claude",
                  notification: {
                    method: "turn/started",
                    params: { threadId: threadA.id, turnId: "dst-turn-a", turn: { id: "dst-turn-a", status: "in_progress" } },
                  },
                });
                emit({
                  backend: "claude",
                  notification: {
                    method: "turn/completed",
                    params: { threadId: threadA.id, turnId: "dst-turn-a", turn: { id: "dst-turn-a", status: "completed", output: [] } },
                  },
                });
              });
            }

            while (scheduler.count() > 0) {
              await act(async () => {
                await scheduler.waitOne();
              });
            }

            // Regardless of interleaving order, Thread B's active turn must be intact.
            await act(async () => {
              selectThread(threadB);
            });
            while (scheduler.count() > 0) {
              await act(async () => {
                await scheduler.waitOne();
              });
            }
            expect(latestSession?.activeTurnId).toBe("dst-turn-b");
            fireEvent.change(screen.getByLabelText("Reply"), { target: { value: "Steer B" } });
            await act(async () => {
              fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter", metaKey: true });
            });
            expect(steerRequests[0]?.expectedTurnId).toBe("dst-turn-b");

            if (completeBeforeResolve && startResolves) {
              await act(async () => {
                selectThread(threadA);
              });
              while (scheduler.count() > 0) {
                await act(async () => {
                  await scheduler.waitOne();
                });
              }
              expect(latestSession?.activeTurnId).toBeUndefined();
            }
          } finally {
            cleanup();
          }
        },
      ),
      { numRuns: 5 },
    );
  });

  it("does not inject Thread A's queued send into Thread B's visible queue or corrupt draftStore when unfocused", async () => {
    const backends = makeBackends();
    const threadA = makeThread("claude", "thread-queue-a", "Queue A");
    const threadB = makeThread("acp:antigravity", "thread-queue-b", "Queue B");
    const scopeA = buildThreadComposerScopeKey(threadA.source, threadA.id);
    const scopeB = buildThreadComposerScopeKey(threadB.source, threadB.id);
    const startDeferred = createDeferred<StartTurnResponse>();
    const startTurn = vi.fn(() => startDeferred.promise);
    const { result: storeHook } = renderHook(() => useComposerDraftStore());
    const store = storeHook.current;
    store.setQueuedTurns(scopeB, [
      {
        id: "existing-b",
        text: "Existing B queued",
        imageAttachments: [],
        fileAttachments: [],
        queueEntryId: "queue-b-1",
      },
    ]);

    let selectThread!: (next: NavigationThreadSummary) => void;
    function QueueHarness() {
      const [selected, setSelected] = useState<NavigationThreadSummary>(threadA);
      selectThread = setSelected;
      const desktopApi = useMemo<DesktopApi>(() => ({
        startTurn,
        onAgentEvent: () => () => undefined,
      }), []);
      return (
        <Composer
          activeTurnId={selected.id === threadB.id ? "turn-b-active" : undefined}
          activeTurnConfirmed={selected.id === threadB.id}
          backends={backends}
          desktopApi={desktopApi}
          disabled={false}
          draftStore={store}
          skills={[]}
          thread={selected}
        />
      );
    }

    try {
      render(<QueueHarness />);
      fireEvent.change(screen.getByLabelText("Reply"), { target: { value: "Queued on A" } });
      await act(async () => {
        fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter", metaKey: true });
      });
      expect(startTurn).toHaveBeenCalledOnce();

      await act(async () => {
        selectThread(threadB);
      });

      await act(async () => {
        startDeferred.resolve({
          backend: "claude",
          threadId: threadA.id,
          turnId: "queue-entry-a",
          queueStatus: "queued",
          queueEntryId: "queue-entry-a",
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getAllByLabelText("Queued message")).toHaveLength(1);
      expect(screen.getByLabelText("Queued message")).toHaveTextContent("Existing B queued");
      expect(store.getQueuedTurns(scopeB).map((entry) => entry.text)).toEqual(["Existing B queued"]);
      expect(store.getQueuedTurns(scopeA).map((entry) => entry.text)).toEqual(["Queued on A"]);
    } finally {
      cleanup();
    }
  });

  it("does not leave a finished unfocused thread stuck Thinking when stopTurn fails with a non-stale error", async () => {
    const backends = makeBackends();
    const threadA = makeThread("claude", "thread-stop-err-a", "Stop Err A");
    const threadB = makeThread("acp:antigravity", "thread-stop-err-b", "Stop Err B");
    const listeners = new Set<(event: AgentEvent) => void>();
    const emit = (event: AgentEvent) => {
      for (const listener of [...listeners]) listener(event);
    };
    const interruptDeferred = createDeferred<InterruptTurnResponse>();
    const interruptTurn = vi.fn(() => interruptDeferred.promise);
    const readThread = vi.fn(async (req: { backend?: string; threadId: string }): Promise<AppServerReadThreadResponse> => {
      if (req.threadId === threadA.id) {
        return await new Promise<AppServerReadThreadResponse>(() => undefined);
      }
      return {
        backend: (req.backend ?? "acp:antigravity") as AppServerReadThreadResponse["backend"],
        fetchedAt: Date.now(),
        threadId: req.threadId,
        threadStatus: "idle",
        replay: { entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
      };
    });
    const { result: storeHook } = renderHook(() => useComposerDraftStore());
    let selectThread!: (next: NavigationThreadSummary) => void;
    let latestSession: ReturnType<typeof useThreadSessionState> | undefined;

    function StopNonStaleHarness() {
      const [selected, setSelected] = useState<NavigationThreadSummary>(threadA);
      selectThread = setSelected;
      const desktopApi = useMemo<DesktopApi>(() => ({
        interruptTurn,
        readThread,
        onAgentEvent: (listener) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      }), []);
      const session = useThreadSessionState({ desktopApi, thread: selected });
      latestSession = session;
      return (
        <Composer
          activeTurnId={session.activeTurnId}
          activeTurnConfirmed={session.activeTurnConfirmed}
          backends={backends}
          desktopApi={desktopApi}
          disabled={false}
          draftStore={storeHook.current}
          onActiveTurnIdChange={session.setActiveTurnId}
          onPendingStatusChange={session.setPendingStatusText}
          skills={[]}
          thread={selected}
        />
      );
    }

    try {
      render(<StopNonStaleHarness />);
      await act(async () => {
        emit({
          backend: "claude",
          notification: {
            method: "turn/started",
            params: { threadId: threadA.id, turnId: "turn-stop-1", turn: { id: "turn-stop-1", status: "in_progress" } },
          },
        });
      });

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Stop" }));
      });
      expect(interruptTurn).toHaveBeenCalledOnce();

      await act(async () => {
        selectThread(threadB);
      });

      await act(async () => {
        emit({
          backend: "claude",
          notification: {
            method: "turn/completed",
            params: { threadId: threadA.id, turnId: "turn-stop-1", turn: { id: "turn-stop-1", status: "completed", output: [] } },
          },
        });
      });

      await act(async () => {
        interruptDeferred.reject(new Error("Temporary transport failure"));
        await Promise.resolve();
        await Promise.resolve();
      });

      await act(async () => {
        selectThread(threadA);
      });
      expect(latestSession?.activeTurnId).toBeUndefined();
      expect(latestSession?.pendingStatusText).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it("preserves active-turn pending status when an unfocused held steer settles while the turn is still running", async () => {
    const backends = makeBackends();
    const threadA = makeThread("acp:antigravity", "thread-held-unfocused-a", "Held Unfocused A");
    const threadB = makeThread("claude", "thread-held-unfocused-b", "Held Unfocused B");
    const listeners = new Set<(event: AgentEvent) => void>();
    const emit = (event: AgentEvent) => {
      for (const listener of [...listeners]) listener(event);
    };
    const steerDeferred = createDeferred<SteerTurnResponse>();
    const steerTurn = vi.fn(() => steerDeferred.promise);
    const readThread = vi.fn(async (): Promise<AppServerReadThreadResponse> =>
      await new Promise<AppServerReadThreadResponse>(() => undefined),
    );
    const { result: storeHook } = renderHook(() => useComposerDraftStore());
    let selectThread!: (next: NavigationThreadSummary) => void;
    let latestSession: ReturnType<typeof useThreadSessionState> | undefined;

    function HeldUnfocusedHarness() {
      const [selected, setSelected] = useState<NavigationThreadSummary>(threadA);
      selectThread = setSelected;
      const desktopApi = useMemo<DesktopApi>(() => ({
        steerTurn,
        readThread,
        onAgentEvent: (listener) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      }), []);
      const session = useThreadSessionState({ desktopApi, thread: selected });
      latestSession = session;
      return (
        <Composer
          activeTurnId={session.activeTurnId}
          activeTurnConfirmed={session.activeTurnConfirmed}
          backends={backends}
          desktopApi={desktopApi}
          disabled={false}
          draftStore={storeHook.current}
          onActiveTurnIdChange={session.setActiveTurnId}
          onPendingStatusChange={session.setPendingStatusText}
          skills={[]}
          thread={selected}
        />
      );
    }

    try {
      render(<HeldUnfocusedHarness />);
      await act(async () => {
        emit({
          backend: "acp:antigravity",
          notification: {
            method: "turn/started",
            params: { threadId: threadA.id, turnId: "turn-held-a", turn: { id: "turn-held-a", status: "in_progress" } },
          },
        });
      });

      fireEvent.change(screen.getByLabelText("Reply"), { target: { value: "Steer while switching" } });
      await act(async () => {
        fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter", metaKey: true });
      });
      expect(steerTurn).toHaveBeenCalledOnce();

      await act(async () => {
        selectThread(threadB);
      });

      await act(async () => {
        steerDeferred.resolve({
          backend: "acp:antigravity",
          threadId: threadA.id,
          turnId: "turn-held-a",
          disposition: "held",
          holdReason: "Held by owner",
          scheduledAction: {
            id: "scheduled-action:steer:unfocused-held",
            backend: "acp:antigravity",
            threadId: threadA.id,
            kind: "turn",
            origin: "desktop",
            status: "held",
            scheduledFor: Date.now(),
            displayText: "Steer while switching",
            manualReleaseRequired: true,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      await act(async () => {
        selectThread(threadA);
      });
      expect(latestSession?.activeTurnId).toBe("turn-held-a");
      expect(latestSession?.pendingStatusText).toBe("Thinking");
    } finally {
      cleanup();
    }
  });

  it("does not leak releaseHeldQueuedTurn retry errors into the visible thread after switching", async () => {
    const backends = makeBackends();
    const threadA = makeThread("claude", "thread-retry-err-a", "Retry Err A");
    const threadB = makeThread("acp:antigravity", "thread-retry-err-b", "Retry Err B");
    const scopeA = buildThreadComposerScopeKey(threadA.source, threadA.id);
    const releaseDeferred = createDeferred<ReleaseQueuedTurnResponse>();
    const releaseQueuedTurn = vi.fn(() => releaseDeferred.promise);
    const { result: storeHook } = renderHook(() => useComposerDraftStore());
    storeHook.current.setQueuedTurns(scopeA, [
      {
        id: "held-err-a",
        text: "Retry A",
        imageAttachments: [],
        fileAttachments: [],
        queueEntryId: "queue-err-a",
        manualReleaseRequired: true,
        holdReason: "Held",
      },
    ]);
    let selectThread!: (next: NavigationThreadSummary) => void;

    function RetryErrHarness() {
      const [selected, setSelected] = useState<NavigationThreadSummary>(threadA);
      selectThread = setSelected;
      const desktopApi = useMemo<DesktopApi>(() => ({
        releaseQueuedTurn,
        onAgentEvent: () => () => undefined,
      }), []);
      return (
        <Composer
          backends={backends}
          desktopApi={desktopApi}
          disabled={false}
          draftStore={storeHook.current}
          skills={[]}
          thread={selected}
        />
      );
    }

    try {
      render(<RetryErrHarness />);
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      });
      expect(releaseQueuedTurn).toHaveBeenCalledOnce();

      await act(async () => {
        selectThread(threadB);
      });

      await act(async () => {
        releaseDeferred.resolve({
          queueEntryId: "queue-err-a",
          disposition: "blocked",
          errorMessage: "Provider busy on Thread A",
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.queryByText("Provider busy on Thread A")).not.toBeInTheDocument();
    } finally {
      cleanup();
    }
  });

  it("uses atomic session guards in visible-scope failure paths when session confirms a turn before Composer syncs", async () => {
    const backends = makeBackends();
    const threadA = makeThread("claude", "thread-atomic-visible-a", "Atomic Visible A");
    const listeners = new Set<(event: AgentEvent) => void>();
    const emit = (event: AgentEvent) => {
      for (const listener of [...listeners]) listener(event);
    };
    const startDeferred = createDeferred<StartTurnResponse>();
    const startTurn = vi.fn(() => startDeferred.promise);
    const readThread = vi.fn(async (): Promise<AppServerReadThreadResponse> =>
      await new Promise<AppServerReadThreadResponse>(() => undefined),
    );
    const { result: storeHook } = renderHook(() => useComposerDraftStore());
    let latestSession: ReturnType<typeof useThreadSessionState> | undefined;

    function AtomicVisibleHarness() {
      const desktopApi = useMemo<DesktopApi>(() => ({
        startTurn,
        readThread,
        onAgentEvent: (listener) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      }), []);
      const session = useThreadSessionState({ desktopApi, thread: threadA });
      latestSession = session;
      return (
        <Composer
          activeTurnId={session.activeTurnId}
          activeTurnConfirmed={session.activeTurnConfirmed}
          backends={backends}
          desktopApi={desktopApi}
          disabled={false}
          draftStore={storeHook.current}
          onActiveTurnIdChange={session.setActiveTurnId}
          onPendingStatusChange={session.setPendingStatusText}
          skills={[]}
          thread={threadA}
        />
      );
    }

    try {
      render(<AtomicVisibleHarness />);
      fireEvent.change(screen.getByLabelText("Reply"), { target: { value: "Race start" } });
      await act(async () => {
        fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter", metaKey: true });
      });
      expect(startTurn).toHaveBeenCalledOnce();

      // Emit an approval request (which confirms the turn synchronously in
      // useThreadSessionState without going through Composer's turn/started
      // listener) and reject startTurn in the same batch before Composer's
      // effect syncs props.activeTurnConfirmed.
      await act(async () => {
        emit({
          backend: "claude",
          notification: {
            method: "item/commandExecution/requestApproval",
            params: {
              threadId: threadA.id,
              turnId: "confirmed-via-approval",
              requestId: "req-1",
              itemId: "item-1",
              command: "echo hi",
            },
          },
        });
        startDeferred.reject(new Error("Stale start failed"));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(latestSession?.activeTurnId).toBe("confirmed-via-approval");
      expect(latestSession?.pendingStatusText).toBe("Waiting for approval");
    } finally {
      cleanup();
    }
  });
});
