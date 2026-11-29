import type {
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadReasoningEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TranscriptList } from "../../features/thread-detail/TranscriptList";
import { buildTranscriptRenderItems } from "../../features/thread-detail/transcript-render-items";
import type { DesktopApi } from "../desktop-api";
import { segmentedTranscriptDisplay } from "../segmented-transcript";
import { useThreadSessionState } from "../useThreadSessionState";

const renderItemsMetrics = vi.hoisted(() => ({
  calls: 0,
  entriesScanned: 0,
}));

vi.mock("../../features/thread-detail/transcript-render-items", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../features/thread-detail/transcript-render-items")>();
  return {
    ...actual,
    buildTranscriptRenderItems: vi.fn((params: Parameters<typeof actual.buildTranscriptRenderItems>[0]) => {
      renderItemsMetrics.calls += 1;
      renderItemsMetrics.entriesScanned += params.entries.length;
      return actual.buildTranscriptRenderItems(params);
    }),
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  renderItemsMetrics.calls = 0;
  renderItemsMetrics.entriesScanned = 0;
});

function createControlledAnimationFrames() {
  const frames = new Map<number, FrameRequestCallback>();
  let nextId = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = ++nextId;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    frames.delete(id);
  });
  const flushNextFrame = () => {
    const pending = [...frames.values()];
    frames.clear();
    act(() => {
      for (const callback of pending) {
        callback(16);
      }
    });
  };
  return { frames, flushNextFrame };
}

function buildThread(id: string): NavigationThreadSummary {
  return {
    id,
    title: "Streaming scaling fixture",
    titleSource: "explicit",
    source: "codex",
    linkedDirectories: [],
    inbox: { inInbox: false },
    updatedAt: 1_000,
  };
}

function buildProxiedHistory(
  count: number,
  onIdRead: () => void,
): AppServerThreadEntry[] {
  const entries: AppServerThreadEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    const turnId = `turn-hist-${Math.floor(index / 2)}`;
    const raw: AppServerThreadEntry =
      index % 2 === 0
        ? {
            type: "message",
            id: `hist-user-${index}`,
            role: "user",
            text: `Prompt ${index}`,
            createdAt: 1_000 + index * 10,
            turn: { id: turnId, status: "completed" },
          }
        : {
            type: "message",
            id: `hist-assistant-${index}`,
            role: "assistant",
            phase: "final",
            text: `Answer ${index}`,
            createdAt: 1_000 + index * 10,
            turn: { id: turnId, status: "completed" },
          };
    entries.push(
      new Proxy(raw, {
        get(target, property, receiver) {
          if (property === "id") {
            onIdRead();
          }
          return Reflect.get(target, property, receiver);
        },
      }),
    );
  }
  return entries;
}

const noopLoadOlder = async () => undefined;

function StreamingHarness(props: {
  desktopApi: DesktopApi;
  thread: NavigationThreadSummary;
  onSession?: (session: ReturnType<typeof useThreadSessionState>) => void;
}) {
  const session = useThreadSessionState({
    desktopApi: props.desktopApi,
    thread: props.thread,
  });
  props.onSession?.(session);
  return (
    <TranscriptList
      threadId={props.thread.id}
      parentThreadId={props.thread.id}
      parentThreadBackend={props.thread.source}
      entries={session.entries}
      activeTurnId={session.activeTurnId}
      activeTurnStartedAt={session.activeTurnStartedAt}
      pendingAssistantMessage={session.pendingAssistantMessage}
      loading={session.loading}
      loadingMore={session.loadingMore}
      onLoadOlder={noopLoadOlder}
    />
  );
}

type DeltaKind = "command" | "reasoning" | "fileChange";

async function measureBurstScaling(params: {
  kind: DeltaKind;
  chunks: number;
  historyCount: number;
}) {
  const { frames, flushNextFrame } = createControlledAnimationFrames();
  let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
  let replayIdReads = 0;
  const historyEntries = buildProxiedHistory(params.historyCount, () => {
    replayIdReads += 1;
  });
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => {
      emit = listener;
      return () => undefined;
    },
    readThread: async ({ backend, threadId }) => ({
      backend: backend ?? "codex",
      threadId,
      fetchedAt: 1_000,
      replay: {
        entries: historyEntries,
        messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    }),
  };
  let latestSession!: ReturnType<typeof useThreadSessionState>;
  const thread = buildThread(`thread-${params.kind}-${params.chunks}-${params.historyCount}`);
  const { unmount } = render(
    <StreamingHarness
      desktopApi={desktopApi}
      thread={thread}
      onSession={(session) => {
        latestSession = session;
      }}
    />,
  );
  await waitFor(() => expect(latestSession.response).toBeDefined());

  // Start the turn and the streaming item before measuring delta bursts.
  act(() => {
    emit({
      backend: "codex",
      notification: {
        method: "turn/started",
        params: {
          threadId: thread.id,
          turn: { id: "turn-live", status: "inProgress" },
        },
      },
    });
    if (params.kind === "command") {
      emit({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: thread.id,
            turnId: "turn-live",
            item: {
              id: "cmd-stream",
              type: "commandExecution",
              command: "pnpm test",
              status: "inProgress",
            },
          },
        },
      });
    } else if (params.kind === "reasoning") {
      emit({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: thread.id,
            turnId: "turn-live",
            item: {
              id: "reason-stream",
              type: "reasoning",
              summary: [],
              content: [],
            },
          },
        },
      });
    } else {
      emit({
        backend: "codex",
        notification: {
          method: "item/fileChange/outputDelta",
          params: {
            threadId: thread.id,
            turnId: "turn-live",
            itemId: "fc-stream",
            delta: "M src/seed.ts\n",
          },
        },
      });
    }
  });
  flushNextFrame();

  const beforeHistorical = latestSession.entries.slice(0, params.historyCount);
  replayIdReads = 0;
  renderItemsMetrics.calls = 0;
  renderItemsMetrics.entriesScanned = 0;
  vi.mocked(buildTranscriptRenderItems).mockClear();

  // Emit N raw streaming deltas in separate act() calls (matching distinct IPC messages
  // arriving within one animation frame).
  for (let index = 0; index < params.chunks; index += 1) {
    act(() => {
      if (params.kind === "command") {
        emit({
          backend: "codex",
          notification: {
            method: "item/commandExecution/outputDelta",
            params: {
              threadId: thread.id,
              turnId: "turn-live",
              itemId: "cmd-stream",
              delta: `line-${index}\n`,
            },
          },
        });
      } else if (params.kind === "reasoning") {
        if (index === 0) {
          emit({
            backend: "codex",
            notification: {
              method: "item/reasoning/summaryPartAdded",
              params: {
                threadId: thread.id,
                turnId: "turn-live",
                itemId: "reason-stream",
                summaryIndex: 0,
              },
            },
          });
        }
        emit({
          backend: "codex",
          notification:
            index % 2 === 0
              ? {
                  method: "item/reasoning/summaryTextDelta",
                  params: {
                    threadId: thread.id,
                    turnId: "turn-live",
                    itemId: "reason-stream",
                    summaryIndex: 0,
                    delta: `s${index} `,
                  },
                }
              : {
                  method: "item/reasoning/textDelta",
                  params: {
                    threadId: thread.id,
                    turnId: "turn-live",
                    itemId: "reason-stream",
                    contentIndex: 0,
                    delta: `c${index} `,
                  },
                },
        });
      } else {
        emit({
          backend: "codex",
          notification: {
            method: "item/fileChange/outputDelta",
            params: {
              threadId: thread.id,
              turnId: "turn-live",
              itemId: "fc-stream",
              delta: `M src/file-${index}.ts\n`,
            },
          },
        });
      }
    });
  }

  const pendingFrameCountBeforeFlush = frames.size;
  flushNextFrame();

  const preservedReferences = beforeHistorical.every(
    (entry, index) => latestSession.entries[index] === entry,
  );
  // Verify the coalesced payload actually landed in the rendered session entries.
  if (params.kind === "command") {
    const cmdEntry = latestSession.entries.find(
      (entry): entry is AppServerThreadActivityEntry =>
        entry.type === "activity" && entry.details.some((detail) => detail.id === "cmd-stream"),
    );
    const expectedOutput = Array.from({ length: params.chunks }, (_, i) => `line-${i}\n`).join("");
    expect(cmdEntry?.details.find((detail) => detail.id === "cmd-stream")?.command?.output).toBe(
      expectedOutput,
    );
  } else if (params.kind === "reasoning") {
    const reasonEntry = latestSession.entries.find(
      (entry): entry is AppServerThreadReasoningEntry =>
        entry.type === "reasoning" && entry.id === "reason-stream",
    );
    const expectedSummary = Array.from({ length: params.chunks }, (_, i) => (i % 2 === 0 ? `s${i} ` : "")).join("");
    const expectedContent = Array.from({ length: params.chunks }, (_, i) => (i % 2 === 1 ? `c${i} ` : "")).join("");
    expect(reasonEntry?.summary).toEqual([expectedSummary]);
    expect(reasonEntry?.content).toEqual([expectedContent]);
  } else {
    const fcEntry = latestSession.entries.find(
      (entry): entry is AppServerThreadActivityEntry =>
        entry.type === "activity" && entry.id === "live-file-change-fc-stream",
    );
    expect(fcEntry?.details.some((detail) => detail.path === `src/file-${params.chunks - 1}.ts`)).toBe(true);
  }
  const metrics = {
    replayIdReads,
    renderItemsCalls: renderItemsMetrics.calls,
    renderItemsEntriesScanned: renderItemsMetrics.entriesScanned,
    pendingFrameCountBeforeFlush,
    preservedReferences,
  };
  unmount();
  return metrics;
}

async function measureHookOnlyBurstReads(params: {
  kind: DeltaKind;
  chunks: number;
  historyCount: number;
}) {
  const { flushNextFrame } = createControlledAnimationFrames();
  let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
  let replayIdReads = 0;
  const historyEntries = buildProxiedHistory(params.historyCount, () => {
    replayIdReads += 1;
  });
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => {
      emit = listener;
      return () => undefined;
    },
    readThread: async ({ backend, threadId }) => ({
      backend: backend ?? "codex",
      threadId,
      fetchedAt: 1_000,
      replay: {
        entries: historyEntries,
        messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    }),
  };
  const thread = buildThread(`hook-${params.kind}-${params.chunks}-${params.historyCount}`);
  const { result, unmount } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
  await waitFor(() => expect(result.current.response).toBeDefined());

  act(() => {
    emit({
      backend: "codex",
      notification: {
        method: "turn/started",
        params: { threadId: thread.id, turn: { id: "turn-live", status: "inProgress" } },
      },
    });
    if (params.kind === "command") {
      emit({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: thread.id,
            turnId: "turn-live",
            item: { id: "cmd-stream", type: "commandExecution", command: "pnpm test", status: "inProgress" },
          },
        },
      });
    } else if (params.kind === "reasoning") {
      emit({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: thread.id,
            turnId: "turn-live",
            item: { id: "reason-stream", type: "reasoning", summary: [], content: [] },
          },
        },
      });
    } else {
      emit({
        backend: "codex",
        notification: {
          method: "item/fileChange/outputDelta",
          params: { threadId: thread.id, turnId: "turn-live", itemId: "fc-stream", delta: "M src/seed.ts\n" },
        },
      });
    }
  });
  flushNextFrame();

  replayIdReads = 0;
  for (let index = 0; index < params.chunks; index += 1) {
    act(() => {
      if (params.kind === "command") {
        emit({
          backend: "codex",
          notification: {
            method: "item/commandExecution/outputDelta",
            params: { threadId: thread.id, turnId: "turn-live", itemId: "cmd-stream", delta: `l${index}\n` },
          },
        });
      } else if (params.kind === "reasoning") {
        emit({
          backend: "codex",
          notification: {
            method: "item/reasoning/summaryTextDelta",
            params: { threadId: thread.id, turnId: "turn-live", itemId: "reason-stream", summaryIndex: 0, delta: `r${index} ` },
          },
        });
      } else {
        emit({
          backend: "codex",
          notification: {
            method: "item/fileChange/outputDelta",
            params: { threadId: thread.id, turnId: "turn-live", itemId: "fc-stream", delta: `M src/f-${index}.ts\n` },
          },
        });
      }
    });
  }
  flushNextFrame();
  const reads = replayIdReads;
  unmount();
  return reads;
}

describe("streaming delta coalescing and N x M scaling bounds", () => {
  it.each<DeltaKind>(["command", "reasoning", "fileChange"])(
    "coalesces %s deltas across (N, 2N, 4N) chunks and (M, 2M, 4M) history without O(N * M) merge or render work",
    async (kind) => {
      const n1m1 = await measureBurstScaling({ kind, chunks: 16, historyCount: 20 });
      const n2m1 = await measureBurstScaling({ kind, chunks: 32, historyCount: 20 });
      const n4m1 = await measureBurstScaling({ kind, chunks: 64, historyCount: 20 });
      const n1m2 = await measureBurstScaling({ kind, chunks: 16, historyCount: 40 });
      const n1m4 = await measureBurstScaling({ kind, chunks: 16, historyCount: 80 });
      const n4m4 = await measureBurstScaling({ kind, chunks: 64, historyCount: 80 });

      for (const sample of [n1m1, n2m1, n4m1, n1m2, n1m4, n4m4]) {
        expect(sample.preservedReferences).toBe(true);
        // Coalesced into at most one scheduled animation frame per burst.
        expect(sample.pendingFrameCountBeforeFlush).toBeLessThanOrEqual(1);
        // buildTranscriptRenderItems runs once for the coalesced frame, not N times.
        expect(sample.renderItemsCalls).toBe(1);
      }

      // Scaling N -> 2N -> 4N with M fixed must keep render scans and replay reads constant.
      expect(n2m1.renderItemsEntriesScanned).toBe(n1m1.renderItemsEntriesScanned);
      expect(n4m1.renderItemsEntriesScanned).toBe(n1m1.renderItemsEntriesScanned);
      expect(n2m1.replayIdReads).toBe(n1m1.replayIdReads);
      expect(n4m1.replayIdReads).toBe(n1m1.replayIdReads);

      // Scaling both N (4x) and M (4x) together must grow linearly with M (~4x), not quadratically (~16x).
      expect(n4m4.renderItemsEntriesScanned).toBeLessThanOrEqual(
        n1m1.renderItemsEntriesScanned * 4.5,
      );
      expect(n4m4.replayIdReads).toBeLessThanOrEqual(n1m1.replayIdReads * 4.5);
      expect(n1m4.renderItemsEntriesScanned).toBeLessThanOrEqual(
        n1m2.renderItemsEntriesScanned * 2.5,
      );

      // Inside useThreadSessionState itself (without TranscriptList's single coalesced render),
      // mergeTranscriptEntries and pruneOptimisticEntries must perform zero reads on historical rows.
      expect(await measureHookOnlyBurstReads({ kind, chunks: 64, historyCount: 80 })).toBe(0);
    },
  );

  it("keeps mergeTranscriptEntries historical reads at zero across multiple flushed frames", async () => {
    const { flushNextFrame } = createControlledAnimationFrames();
    let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
    let replayIdReads = 0;
    const historyCount = 60;
    const historyEntries = buildProxiedHistory(historyCount, () => {
      replayIdReads += 1;
    });
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        emit = listener;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        threadId,
        fetchedAt: 1_000,
        replay: {
          entries: historyEntries,
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      }),
    };
    const thread = buildThread("thread-multi-frame");
    const { result, unmount } = renderHook(() =>
      useThreadSessionState({ desktopApi, thread }),
    );
    await waitFor(() => expect(result.current.response).toBeDefined());

    act(() => {
      emit({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: thread.id, turn: { id: "turn-1", status: "inProgress" } },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: thread.id,
            turnId: "turn-1",
            item: { id: "cmd-1", type: "commandExecution", command: "pnpm build", status: "inProgress" },
          },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: thread.id,
            turnId: "turn-1",
            item: { id: "reason-1", type: "reasoning", summary: [], content: [] },
          },
        },
      });
    });

    const beforeHistorical = result.current.entries.slice(0, historyCount);
    replayIdReads = 0;

    for (let frame = 0; frame < 16; frame += 1) {
      act(() => {
        emit({
          backend: "codex",
          notification: {
            method: "item/commandExecution/outputDelta",
            params: { threadId: thread.id, turnId: "turn-1", itemId: "cmd-1", delta: `f${frame}:` },
          },
        });
        emit({
          backend: "codex",
          notification: {
            method: "item/reasoning/summaryTextDelta",
            params: { threadId: thread.id, turnId: "turn-1", itemId: "reason-1", summaryIndex: 0, delta: `r${frame} ` },
          },
        });
      });
      flushNextFrame();
      expect(
        beforeHistorical.every((entry, index) => result.current.entries[index] === entry),
      ).toBe(true);
    }

    // Across all 16 flushed frames, mergeTranscriptEntries & pruneOptimisticEntries
    // never re-read any of the 60 historical entries.
    expect(replayIdReads).toBe(0);

    const cmdEntry = result.current.entries.find(
      (entry): entry is AppServerThreadActivityEntry =>
        entry.type === "activity" && entry.details.some((detail) => detail.id === "cmd-1"),
    );
    const reasonEntry = result.current.entries.find(
      (entry): entry is AppServerThreadReasoningEntry =>
        entry.type === "reasoning" && entry.id === "reason-1",
    );
    expect(cmdEntry?.details.find((detail) => detail.id === "cmd-1")?.command?.output).toBe(
      Array.from({ length: 16 }, (_, frame) => `f${frame}:`).join(""),
    );
    expect(reasonEntry?.summary).toEqual([
      Array.from({ length: 16 }, (_, frame) => `r${frame} `).join(""),
    ]);
    unmount();
  });

  it("flushes buffered command and reasoning deltas synchronously on item/completed and matches replay", async () => {
    const { frames } = createControlledAnimationFrames();
    let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
    let replayEntries: AppServerThreadEntry[] = [];
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        emit = listener;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        threadId,
        fetchedAt: 2_000,
        replay: {
          entries: replayEntries,
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      }),
    };
    const thread = buildThread("thread-parity");
    const { result, unmount } = renderHook(() =>
      useThreadSessionState({ desktopApi, thread }),
    );
    await waitFor(() => expect(result.current.response).toBeDefined());

    // Emit started + buffered deltas + completed WITHOUT advancing animation frames.
    act(() => {
      emit({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: thread.id, turn: { id: "turn-1", status: "inProgress" } },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: thread.id,
            turnId: "turn-1",
            item: { id: "cmd-1", type: "commandExecution", command: "echo hi", status: "inProgress" },
          },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/commandExecution/outputDelta",
          params: { threadId: thread.id, turnId: "turn-1", itemId: "cmd-1", delta: "hel" },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/commandExecution/outputDelta",
          params: { threadId: thread.id, turnId: "turn-1", itemId: "cmd-1", delta: "lo\n" },
        },
      });
      // item/completed without aggregatedOutput must retain all buffered deltas.
      emit({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: thread.id,
            turnId: "turn-1",
            item: { id: "cmd-1", type: "commandExecution", command: "echo hi", status: "completed", exitCode: 0 },
          },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: thread.id,
            turnId: "turn-1",
            item: { id: "reason-1", type: "reasoning", summary: [], content: [] },
          },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/reasoning/summaryPartAdded",
          params: { threadId: thread.id, turnId: "turn-1", itemId: "reason-1", summaryIndex: 0 },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/reasoning/summaryTextDelta",
          params: { threadId: thread.id, turnId: "turn-1", itemId: "reason-1", summaryIndex: 0, delta: "Check " },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/reasoning/summaryTextDelta",
          params: { threadId: thread.id, turnId: "turn-1", itemId: "reason-1", summaryIndex: 0, delta: "tests" },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/reasoning/textDelta",
          params: { threadId: thread.id, turnId: "turn-1", itemId: "reason-1", contentIndex: 0, delta: "detail" },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: thread.id,
            turnId: "turn-1",
            item: { id: "reason-1", type: "reasoning", summary: [], content: [] },
          },
        },
      });
      // Empty encrypted-only reasoning item must be dropped on completion.
      emit({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: thread.id,
            turnId: "turn-1",
            item: { id: "reason-empty", type: "reasoning", summary: [], content: [] },
          },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/reasoning/summaryPartAdded",
          params: { threadId: thread.id, turnId: "turn-1", itemId: "reason-empty", summaryIndex: 0 },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: thread.id,
            turnId: "turn-1",
            item: { id: "reason-empty", type: "reasoning", summary: [], content: [] },
          },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: { threadId: thread.id, turnId: "turn-1", turn: { id: "turn-1", status: "completed", output: [] } },
        },
      });
    });

    // All pending frames should have been drained/cancelled at boundary completion.
    expect(frames.size).toBe(0);

    const liveCmd = result.current.entries.find(
      (entry): entry is AppServerThreadActivityEntry =>
        entry.type === "activity" && entry.details.some((detail) => detail.id === "cmd-1"),
    );
    const liveReason = result.current.entries.find(
      (entry): entry is AppServerThreadReasoningEntry =>
        entry.type === "reasoning" && entry.id === "reason-1",
    );
    expect(liveCmd?.details.find((detail) => detail.id === "cmd-1")?.command?.output).toBe("hello\n");
    expect(liveReason?.status).toBe("completed");
    expect(liveReason?.summary).toEqual(["Check tests"]);
    expect(liveReason?.content).toEqual(["detail"]);
    expect(result.current.entries.some((entry) => entry.id === "reason-empty")).toBe(false);

    // Authoritative reload must match live state and prune live duplicates.
    replayEntries = [
      {
        type: "activity",
        id: "replay-cmd-1",
        summary: "Ran echo",
        status: "completed",
        turn: { id: "turn-1", status: "completed" },
        details: [
          {
            id: "cmd-1",
            kind: "command",
            label: "echo hi",
            status: "completed",
            command: { displayCommand: "echo hi", output: "hello\n", exitCode: 0 },
          },
        ],
      },
      {
        type: "reasoning",
        id: "reason-1",
        status: "completed",
        turn: { id: "turn-1", status: "completed" },
        summary: ["Check tests"],
        content: ["detail"],
      },
    ];
    await act(async () => {
      await result.current.reload();
    });

    const replayedCmd = result.current.entries.find(
      (entry): entry is AppServerThreadActivityEntry =>
        entry.type === "activity" && entry.details.some((detail) => detail.id === "cmd-1"),
    );
    const replayedReason = result.current.entries.find(
      (entry): entry is AppServerThreadReasoningEntry =>
        entry.type === "reasoning" && entry.id === "reason-1",
    );
    expect(result.current.entries).toHaveLength(2);
    expect(replayedCmd?.details.find((detail) => detail.id === "cmd-1")?.command?.output).toBe("hello\n");
    expect(replayedReason?.summary).toEqual(["Check tests"]);
    expect(replayedReason?.content).toEqual(["detail"]);
    unmount();
  });

  it("cancels scheduled delta flush frames on unmount", async () => {
    const { frames } = createControlledAnimationFrames();
    let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        emit = listener;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        threadId,
        fetchedAt: 1_000,
        replay: {
          entries: [],
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      }),
    };
    const thread = buildThread("thread-unmount");
    const { result, unmount } = renderHook(() =>
      useThreadSessionState({ desktopApi, thread }),
    );
    await waitFor(() => expect(result.current.response).toBeDefined());

    act(() => {
      emit({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: thread.id,
            turnId: "turn-1",
            item: { id: "cmd-1", type: "commandExecution", command: "tail -f", status: "inProgress" },
          },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/commandExecution/outputDelta",
          params: { threadId: thread.id, turnId: "turn-1", itemId: "cmd-1", delta: "chunk\n" },
        },
      });
    });

    expect(frames.size).toBe(1);
    unmount();
    expect(frames.size).toBe(0);
  });

  it("handles cold reasoning deltas without item/started and preserves zero replay reads on subsequent frames", async () => {
    const { flushNextFrame } = createControlledAnimationFrames();
    let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
    let replayIdReads = 0;
    const historyCount = 40;
    const historyEntries = buildProxiedHistory(historyCount, () => {
      replayIdReads += 1;
    });
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        emit = listener;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        threadId,
        fetchedAt: 1_000,
        replay: {
          entries: historyEntries,
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      }),
    };
    const thread = buildThread("thread-cold-reasoning");
    const { result, unmount } = renderHook(() =>
      useThreadSessionState({ desktopApi, thread }),
    );
    await waitFor(() => expect(result.current.response).toBeDefined());

    // Frame 1: cold reasoning deltas (no prior item/started) create the entry once.
    act(() => {
      emit({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: thread.id, turn: { id: "turn-1", status: "inProgress" } },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/reasoning/summaryTextDelta",
          params: { threadId: thread.id, turnId: "turn-1", itemId: "reason-cold", summaryIndex: 0, delta: "First " },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/reasoning/summaryTextDelta",
          params: { threadId: thread.id, turnId: "turn-1", itemId: "reason-cold", summaryIndex: 0, delta: "batch " },
        },
      });
    });
    flushNextFrame();

    const beforeHistorical = result.current.entries.slice(0, historyCount);
    replayIdReads = 0;

    // Frames 2..9: subsequent deltas stay in pendingReasoningEntries with zero replay reads.
    for (let frame = 0; frame < 8; frame += 1) {
      act(() => {
        emit({
          backend: "codex",
          notification: {
            method: "item/reasoning/summaryTextDelta",
            params: { threadId: thread.id, turnId: "turn-1", itemId: "reason-cold", summaryIndex: 0, delta: `p${frame} ` },
          },
        });
      });
      flushNextFrame();
      expect(
        beforeHistorical.every((entry, index) => result.current.entries[index] === entry),
      ).toBe(true);
    }

    expect(replayIdReads).toBe(0);
    const reasoning = result.current.entries.find(
      (entry): entry is AppServerThreadReasoningEntry =>
        entry.type === "reasoning" && entry.id === "reason-cold",
    );
    expect(reasoning?.summary).toEqual(["First batch p0 p1 p2 p3 p4 p5 p6 p7 "]);
    unmount();
  });

  it("flushes buffered deltas for a background thread immediately when selecting it", async () => {
    createControlledAnimationFrames();
    let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        emit = listener;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        threadId,
        fetchedAt: 1_000,
        replay: {
          entries: [],
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      }),
    };
    const threadA = buildThread("thread-a");
    const threadB = buildThread("thread-b");
    const { result, rerender, unmount } = renderHook(
      ({ activeThread }: { activeThread: NavigationThreadSummary }) =>
        useThreadSessionState({ desktopApi, thread: activeThread }),
      { initialProps: { activeThread: threadA } },
    );
    await waitFor(() => expect(result.current.response).toBeDefined());

    // Start and open thread B once so its transcript is retained while unfocused.
    rerender({ activeThread: threadB });
    await waitFor(() => expect(result.current.response?.threadId).toBe("thread-b"));
    act(() => {
      emit({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-b",
            turnId: "turn-b",
            item: { id: "cmd-b", type: "commandExecution", command: "echo b", status: "inProgress" },
          },
        },
      });
    });

    // Switch back to thread A, then emit buffered outputDelta for thread B (without flushing rAF).
    rerender({ activeThread: threadA });
    act(() => {
      emit({
        backend: "codex",
        notification: {
          method: "item/commandExecution/outputDelta",
          params: { threadId: "thread-b", turnId: "turn-b", itemId: "cmd-b", delta: "from-background\n" },
        },
      });
    });

    // Switching back to thread B must flush its buffered deltas immediately.
    rerender({ activeThread: threadB });
    const cmdEntry = result.current.entries.find(
      (entry): entry is AppServerThreadActivityEntry =>
        entry.type === "activity" && entry.details.some((detail) => detail.id === "cmd-b"),
    );
    expect(cmdEntry?.details.find((detail) => detail.id === "cmd-b")?.command?.output).toBe(
      "from-background\n",
    );
    unmount();
  });

  it("preserves SegmentedArray display segments and avoids materializing loadedHistory pages during streaming delta frames", async () => {
    const { flushNextFrame } = createControlledAnimationFrames();
    let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
    let olderPageIdReads = 0;
    const olderPageEntries = buildProxiedHistory(40, () => {
      olderPageIdReads += 1;
    });
    const tailHistoryEntries: AppServerThreadEntry[] = [
      {
        type: "message",
        id: "tail-user-1",
        role: "user",
        text: "Latest prompt",
        createdAt: 5_000,
        turn: { id: "turn-tail-1", status: "completed" },
      },
      {
        type: "message",
        id: "tail-assistant-1",
        role: "assistant",
        phase: "final",
        text: "Latest answer",
        createdAt: 5_010,
        turn: { id: "turn-tail-1", status: "completed" },
      },
    ];
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        emit = listener;
        return () => undefined;
      },
      readThread: async ({ backend, threadId, before }) => ({
        backend: backend ?? "codex",
        threadId,
        fetchedAt: 5_000,
        replay: before === "cursor-older"
          ? {
              entries: olderPageEntries,
              messages: [],
              pagination: { supportsPagination: true, hasPreviousPage: false },
            }
          : {
              entries: tailHistoryEntries,
              messages: [],
              pagination: {
                supportsPagination: true,
                hasPreviousPage: true,
                previousCursor: "cursor-older",
              },
            },
      }),
    };
    const thread = buildThread("thread-segmented-streaming");
    const { result, unmount } = renderHook(() =>
      useThreadSessionState({ desktopApi, thread }),
    );
    await waitFor(() => expect(result.current.response).toBeDefined());

    // Populate loadedHistory via loadOlder() so combineTranscriptEntries returns a SegmentedArray.
    await act(async () => {
      await result.current.loadOlder();
    });
    expect(segmentedTranscriptDisplay(result.current.entries)).toBeDefined();

    act(() => {
      emit({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: thread.id, turn: { id: "turn-live", status: "inProgress" } },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: thread.id,
            turnId: "turn-live",
            item: { id: "cmd-seg", type: "commandExecution", command: "pnpm test", status: "inProgress" },
          },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: thread.id,
            turnId: "turn-live",
            item: { id: "reason-seg", type: "reasoning", summary: [], content: [] },
          },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/fileChange/outputDelta",
          params: {
            threadId: thread.id,
            turnId: "turn-live",
            itemId: "fc-seg",
            delta: "M src/initial.ts\n",
          },
        },
      });
    });

    olderPageIdReads = 0;

    for (let frame = 0; frame < 6; frame += 1) {
      act(() => {
        emit({
          backend: "codex",
          notification: {
            method: "item/commandExecution/outputDelta",
            params: { threadId: thread.id, turnId: "turn-live", itemId: "cmd-seg", delta: `c${frame}\n` },
          },
        });
        emit({
          backend: "codex",
          notification: {
            method: "item/reasoning/summaryTextDelta",
            params: { threadId: thread.id, turnId: "turn-live", itemId: "reason-seg", summaryIndex: 0, delta: `r${frame} ` },
          },
        });
        emit({
          backend: "codex",
          notification: {
            method: "item/fileChange/outputDelta",
            params: { threadId: thread.id, turnId: "turn-live", itemId: "fc-seg", delta: `M src/f${frame}.ts\n` },
          },
        });
      });
      flushNextFrame();
      const segments = segmentedTranscriptDisplay(result.current.entries);
      expect(segments).toBeDefined();
      expect(olderPageIdReads).toBe(0);
    }

    const segments = segmentedTranscriptDisplay(result.current.entries);
    expect(segments).toBeDefined();
    const cmdEntry = segments?.tail.find(
      (entry): entry is AppServerThreadActivityEntry =>
        entry.type === "activity" && entry.details.some((detail) => detail.id === "cmd-seg"),
    );
    const reasonEntry = segments?.tail.find(
      (entry): entry is AppServerThreadReasoningEntry =>
        entry.type === "reasoning" && entry.id === "reason-seg",
    );
    const fcEntry = segments?.tail.find(
      (entry): entry is AppServerThreadActivityEntry =>
        entry.type === "activity" && entry.id === "live-file-change-fc-seg",
    );
    expect(cmdEntry?.details.find((detail) => detail.id === "cmd-seg")?.command?.output).toBe(
      "c0\nc1\nc2\nc3\nc4\nc5\n",
    );
    expect(reasonEntry?.summary).toEqual(["r0 r1 r2 r3 r4 r5 "]);
    expect(fcEntry?.details.some((detail) => detail.path === "src/f5.ts")).toBe(true);
    expect(olderPageIdReads).toBe(0);
    unmount();
  });

  it("ignores command and file-change output deltas for unopened background threads without scheduling frames or leaking sessions", async () => {
    const { frames, flushNextFrame } = createControlledAnimationFrames();
    let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        emit = listener;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        threadId,
        fetchedAt: 1_000,
        replay: {
          entries: [],
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      }),
    };
    const activeThread = buildThread("thread-active");
    const unopenedThread = buildThread("thread-unopened");
    const { result, rerender, unmount } = renderHook(
      ({ active }: { active: NavigationThreadSummary }) =>
        useThreadSessionState({ desktopApi, thread: active }),
      { initialProps: { active: activeThread } },
    );
    await waitFor(() => expect(result.current.response?.threadId).toBe("thread-active"));

    act(() => {
      emit({
        backend: "codex",
        notification: {
          method: "item/commandExecution/outputDelta",
          params: {
            threadId: unopenedThread.id,
            turnId: "turn-bg",
            itemId: "cmd-bg",
            delta: "ignored output\n",
          },
        },
      });
      // Non-matching header followed by a valid change line must not buffer or
      // leak a retained session into sessionCache for an unopened thread.
      emit({
        backend: "codex",
        notification: {
          method: "item/fileChange/outputDelta",
          params: {
            threadId: unopenedThread.id,
            turnId: "turn-bg",
            itemId: "fc-bg",
            delta: "Success. Updated the following files:\n",
          },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/fileChange/outputDelta",
          params: {
            threadId: unopenedThread.id,
            turnId: "turn-bg",
            itemId: "fc-bg",
            delta: "M src/should-not-leak.ts\n",
          },
        },
      });
    });

    expect(frames.size).toBe(0);
    flushNextFrame();

    rerender({ active: unopenedThread });
    await waitFor(() => expect(result.current.response?.threadId).toBe("thread-unopened"));
    expect(result.current.entries).toEqual([]);
    unmount();
  });

  it("preserves buffered streaming deltas when a superseded background stale-thinking timer aborts", async () => {
    const { flushNextFrame } = createControlledAnimationFrames();
    const realSetTimeout = globalThis.setTimeout;
    const capturedRecheckTimers: Array<() => void> = [];
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: Parameters<typeof setTimeout>[0],
      delay?: number,
      ...args: unknown[]
    ) => {
      if (typeof callback === "function" && typeof delay === "number" && delay >= 1_000) {
        capturedRecheckTimers.push(callback as () => void);
      }
      return realSetTimeout(callback, delay, ...args);
    }) as typeof setTimeout);

    let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        emit = listener;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        threadId,
        fetchedAt: 1_000,
        replay: {
          entries: [],
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      }),
    };
    const threadA = buildThread("thread-stale-a");
    const threadB = buildThread("thread-stale-b");
    const { result, rerender, unmount } = renderHook(
      ({ active }: { active: NavigationThreadSummary }) =>
        useThreadSessionState({ desktopApi, thread: active }),
      { initialProps: { active: threadA } },
    );
    await waitFor(() => expect(result.current.response?.threadId).toBe("thread-stale-a"));

    // Open thread B and start a live command, then return to thread A.
    rerender({ active: threadB });
    await waitFor(() => expect(result.current.response?.threadId).toBe("thread-stale-b"));
    act(() => {
      emit({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: threadB.id, turn: { id: "turn-b", status: "inProgress" } },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: threadB.id,
            turnId: "turn-b",
            item: { id: "cmd-b", type: "commandExecution", command: "pnpm test", status: "inProgress" },
          },
        },
      });
    });

    rerender({ active: threadA });
    // Trigger an idle status on background thread B so the stale-thinking timer is armed.
    act(() => {
      emit({
        backend: "codex",
        notification: {
          method: "thread/status/changed",
          params: { threadId: threadB.id, status: { type: "idle" } },
        },
      });
    });
    expect(capturedRecheckTimers.length).toBeGreaterThanOrEqual(1);
    const staleTimerCallback = capturedRecheckTimers.at(-1)!;

    // Thread B resumes activity (invalidating the recheck deadline) and buffers a delta.
    act(() => {
      emit({
        backend: "codex",
        notification: {
          method: "thread/status/changed",
          params: { threadId: threadB.id, status: { type: "active" } },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/commandExecution/outputDelta",
          params: {
            threadId: threadB.id,
            turnId: "turn-b",
            itemId: "cmd-b",
            delta: "must-not-be-dropped\n",
          },
        },
      });
    });

    // Simulate the superseded stale-thinking timer firing before effect cleanup.
    act(() => {
      staleTimerCallback();
    });
    flushNextFrame();

    // Selecting thread B must still contain the buffered command output.
    rerender({ active: threadB });
    const cmdEntry = result.current.entries.find(
      (entry): entry is AppServerThreadActivityEntry =>
        entry.type === "activity" && entry.details.some((detail) => detail.id === "cmd-b"),
    );
    expect(cmdEntry?.details.find((detail) => detail.id === "cmd-b")?.command?.output).toBe(
      "must-not-be-dropped\n",
    );
    unmount();
  });
});
