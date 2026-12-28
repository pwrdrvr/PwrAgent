import "@testing-library/jest-dom/vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { buildProviderResponseBlockEntry } from "@pwragent/shared/provider-response-block";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerBackendKind,
  AppServerNotification,
  AppServerPendingRequestNotification,
  AppServerReadThreadResponse,
  AppServerToolRequestUserInputNotification,
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadMessage,
  AppServerThreadMessageEntry,
  AppServerThreadReviewEntry,
  AppServerThreadTurnMetadata,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import type { DesktopApi } from "../desktop-api";
import { useFederationThreadEventSubscriptions } from "../useFederationThreadEventSubscriptions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useThreadSessionState } from "../useThreadSessionState";
import {
  DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
  THREAD_HISTORY_PAGE_LIMIT,
} from "../thread-history-limits";
import { readRendererSequence } from "../../features/thread-detail/live-transcript-activity";
import { pullRequestReviewPrompt, pullRequestReviewUrl } from "../../../../shared/__tests__/fixtures/pull-request-review";

function buildThread(params: {
  codexEnvironmentRuntime?: NavigationThreadSummary["codexEnvironmentRuntime"];
  id: string;
  updatedAt: number;
}): NavigationThreadSummary {
  return {
    id: params.id,
    title: `Thread ${params.id}`,
    titleSource: "explicit" as const,
    summary: `Summary for ${params.id}`,
    source: "codex" as const,
    linkedDirectories: [],
    inbox: {
      inInbox: false,
    },
    codexEnvironmentRuntime: params.codexEnvironmentRuntime,
    updatedAt: params.updatedAt,
  };
}

function transcriptLabels(entries: AppServerThreadEntry[]): string[] {
  return entries.map((entry) =>
    entry.type === "message" && "text" in entry
      ? `message:${entry.text}`
      : entry.type === "activity" && "summary" in entry
        ? `activity:${entry.summary}`
        : entry.type
  );
}

function authoritativeTurnUsageLine(): ThreadUsageLineRecord {
  return {
    backend: "codex",
    cachedInputCostMicros: 9_818_317,
    cachedInputTokens: 24_545_792,
    completedAt: 4_000,
    createdAt: 1_000,
    currency: "USD",
    inputTokens: 25_139_426,
    model: "gpt-5.6-sol",
    outputCostMicros: 1_812_620,
    outputTokens: 66_567,
    priceStatus: "priced",
    provider: "openai",
    reasoningOutputTokens: 24_064,
    scope: "turn",
    serviceTier: "standard",
    source: "live",
    status: "pending",
    threadId: "thread-1",
    totalCostMicros: 14_005_473,
    totalTokens: 25_205_993,
    turnId: "turn-1",
    turnUsageAttributed: true,
    uncachedInputCostMicros: 2_374_536,
    uncachedInputTokens: 593_634,
    usageLineId: "codex:thread-1:turn-1:live-token-usage",
  };
}

function messageEntry(params: {
  createdAt: number;
  id: string;
  role?: AppServerThreadMessage["role"];
  text: string;
}): AppServerThreadMessageEntry {
  return {
    type: "message",
    id: params.id,
    role: params.role ?? "assistant",
    text: params.text,
    createdAt: params.createdAt,
  };
}

function reviewEntry(params: {
  createdAt: number;
  id: string;
  review: string;
  turnId?: string;
}): AppServerThreadReviewEntry {
  return {
    type: "review",
    id: params.id,
    review: params.review,
    createdAt: params.createdAt,
    ...(params.turnId
      ? {
          turn: {
            id: params.turnId,
            status: "completed",
          },
        }
      : {}),
  };
}

function readThreadResponse(params: {
  entries: AppServerThreadEntry[];
  fetchedAt?: number;
  hasPreviousPage: boolean;
  previousCursor?: string;
  readDurationMs?: number;
  supportsPagination?: boolean;
  threadId?: string;
  threadStatus?: AppServerReadThreadResponse["threadStatus"];
}): AppServerReadThreadResponse {
  return {
    backend: "codex",
    fetchedAt: params.fetchedAt ?? Date.now(),
    readDurationMs: params.readDurationMs,
    threadId: params.threadId ?? "thread-1",
    threadStatus: params.threadStatus ?? "idle",
    replay: {
      entries: params.entries,
      messages: params.entries
        .filter(
          (entry): entry is AppServerThreadMessageEntry =>
            entry.type === "message"
        )
        .map(({ type: _type, ...message }) => message),
      pagination: {
        supportsPagination: params.supportsPagination ?? true,
        hasPreviousPage: params.hasPreviousPage,
        ...(params.previousCursor
          ? { previousCursor: params.previousCursor }
          : {}),
      },
    },
  };
}

function diffActivity(params: {
  diff: string;
  id: string;
  summary: string;
  turn: AppServerThreadActivityEntry["turn"];
}): AppServerThreadActivityEntry {
  return {
    type: "activity",
    id: params.id,
    summary: params.summary,
    createdAt: Date.now(),
    details: [
      {
        id: `${params.id}-detail`,
        kind: "write",
        label: "Update current.ts",
        fileDiff: {
          kind: "update",
          diff: params.diff,
          additions: 1,
          removals: 1,
        },
      },
    ],
    turn: params.turn,
  };
}

async function waitForThreadHydration(
  result: { current: { response?: AppServerReadThreadResponse } },
  threadId = "thread-1"
): Promise<void> {
  await waitFor(() => {
    expect(result.current.response?.threadId).toBe(threadId);
  });
}

async function flushReactUpdates(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("useThreadSessionState", () => {
  it("projects a live 0.174 image, hook revision boundary and cited reply", async () => {
    let emit: (event: AgentEvent) => void = () => undefined;
    const readThread = vi.fn().mockResolvedValue(readThreadResponse({ entries: [], hasPreviousPage: false }));
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => { emit = listener; return () => undefined; },
      readThread,
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi, thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
    }));
    await waitForThreadHydration(result);
    const memoryCitation = { entries: [{ path: "MEMORY.md", lineStart: 1, lineEnd: 2, note: "Decision" }], threadIds: ["prior"] };
    const items = [
      { id: "image", type: "userMessage", content: [{ type: "image", fileId: "file-A" }] },
      { id: "draft", type: "agentMessage", text: "Draft" },
      { id: "hook", type: "hookPrompt", fragments: [{ text: "Revise", hookRunId: "run-A" }] },
      { id: "revision", type: "agentMessage", text: "Revised", memoryCitation },
    ];
    act(() => {
      for (const [i, item] of items.entries()) {
        const params = { threadId: "thread-1", turnId: "turn-1", item: { ...item, startedAtMs: 1000 + i * 10 } };
        emit({ backend: "codex", notification: { method: "item/started", params } });
        const completed = { ...params, completedAtMs: 1004 + i * 10 };
        emit({ backend: "codex", notification: { method: "item/completed", params: completed } });
        emit({ backend: "codex", notification: { method: "item/completed", params: completed } });
      }
    });
    await flushReactUpdates();
    expect(result.current.entries).toMatchObject([
      { id: "image", role: "user", createdAt: 1000, parts: [{ type: "image", unavailableReason: expect.stringContaining("file-A") }] },
      { id: "draft", role: "assistant", createdAt: 1010 },
      { id: "hook", type: "activity", createdAt: 1020, details: [{ hookRunId: "run-A", markdown: "Revise" }] },
      { id: "revision", role: "assistant", createdAt: 1030, completedAtMs: 1034, memoryCitation },
    ]);

    // An older snapshot of the same items can omit lifecycle and citation
    // fields. Its known start is authoritative when both copies have one.
    const entries = result.current.entries.map((entry): AppServerThreadEntry => {
      if (entry.type === "message" && entry.id === "revision") {
        return { type: "message", id: entry.id, role: entry.role, text: entry.text, turn: entry.turn,
          createdAt: 1034, completedAtMs: 1034 };
      }
      if (entry.type === "message" && entry.id === "draft") {
        return { ...entry, createdAt: 1009, startedAtMs: 1009 };
      }
      return entry;
    });
    readThread.mockResolvedValue(readThreadResponse({ entries, hasPreviousPage: false }));
    await act(async () => { await result.current.reload(); });
    expect(result.current.entries.find((entry) => entry.id === "draft")).toMatchObject({ createdAt: 1009 });
    expect(result.current.response?.replay.messages.at(-1)).toMatchObject({
      id: "revision", createdAt: 1030, startedAtMs: 1030, completedAtMs: 1034, memoryCitation,
    });
  });

  it("renders a revision hook and the following live tool as separate entries", async () => {
    const { buildTranscriptRenderItems } = await import("../../features/thread-detail/transcript-render-items");
    let emit: (event: AgentEvent) => void = () => undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => { emit = listener; return () => undefined; },
      readThread: vi.fn().mockResolvedValue(readThreadResponse({ entries: [], hasPreviousPage: false })),
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi, thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
    }));
    await waitForThreadHydration(result);
    const ids = { threadId: "thread-1", turnId: "turn-1" };
    act(() => {
      for (const item of [
        { id: "hook", type: "hookPrompt", fragments: [{ text: "Revise", hookRunId: "run-A" }] },
        { id: "search", type: "webSearch", query: "codex" },
      ]) {
        emit({ backend: "codex", notification: { method: "item/completed", params: { ...ids, item } } });
      }
    });
    const rows = buildTranscriptRenderItems({ entries: result.current.entries, backend: "codex" });
    const entries = rows.flatMap((row) => row.type === "entry" ? [row.entry] : row.type === "workPhaseGroup" ? row.entries : []);
    expect(entries).toMatchObject([
      { id: "hook", summary: "Hook prompt", details: [{ hookRunId: "run-A" }] },
      { type: "activity", details: [{ id: "search" }] },
    ]);
  });

  it("clears the previous completion when a hydrated group gains a running tool", async () => {
    const first: AppServerThreadActivityEntry = {
      id: "activity-first", type: "activity", summary: "Ran 1 command", status: "completed",
      turn: { id: "t", status: "in_progress" }, startedAtMs: 10, completedAtMs: 20,
      details: [{ id: "first", kind: "command", label: "First", status: "completed", startedAtMs: 10, completedAtMs: 20 }],
    };
    const next: AppServerThreadActivityEntry = {
      ...first, status: "in_progress", completedAtMs: undefined,
      details: [{ id: "first", kind: "command", label: "First", status: "completed" }, { id: "second", kind: "command", label: "Second", status: "in_progress", startedAtMs: 30 }],
    };
    const readThread = vi.fn().mockResolvedValueOnce(readThreadResponse({ entries: [first], hasPreviousPage: false }))
      .mockResolvedValue(readThreadResponse({ entries: [next], hasPreviousPage: false }));
    const { result } = renderHook(() => useThreadSessionState({ desktopApi: { readThread },
      thread: buildThread({ id: "thread-1", updatedAt: 1000 }),
    }));
    await waitForThreadHydration(result);
    await act(async () => { await result.current.reload(); });
    expect(result.current.entries[0]).toMatchObject({ status: "in_progress", startedAtMs: 10, completedAtMs: undefined,
      details: [{ id: "first", startedAtMs: 10, completedAtMs: 20 }, { id: "second", startedAtMs: 30 }],
    });
  });

  it.each(["in_progress", "failed"] as const)("streams output into a %s group after hydration", async (status) => {
    let emit: (event: AgentEvent) => void = () => undefined;
    const group: AppServerThreadActivityEntry = {
      type: "activity", id: "activity-first", summary: "Ran 2 commands", status, startedAtMs: 10,
      turn: { id: "turn-1", status: "in_progress" },
      details: [
        { kind: "command", id: "first", label: "First", startedAtMs: 10, completedAtMs: 20,
          status: status === "failed" ? "failed" : "completed" },
        { kind: "command", id: "second-1", label: "Second", status: "in_progress",
          startedAtMs: 15, command: { displayCommand: "second" } },
      ],
    };
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => { emit = listener; return () => undefined; },
      readThread: vi.fn().mockResolvedValue(readThreadResponse({ entries: [group], hasPreviousPage: false })),
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi, thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
    }));
    await waitForThreadHydration(result);
    const ids = { threadId: "thread-1", turnId: "turn-1" };
    act(() => emit({ backend: "codex", notification: { method: "item/commandExecution/outputDelta",
      params: { ...ids, itemId: "second", delta: "streamed" },
    } }));
    const activity = () => result.current.entries.find((entry) => entry.id === group.id);
    await waitFor(() => expect(activity()).toMatchObject({ details: [{ id: "first" }, { command: { output: "streamed" } }] }));
    act(() => emit({ backend: "codex", notification: { method: "item/completed", params: {
      ...ids, completedAtMs: 30, item: { id: "second", type: "commandExecution", command: "second", status: "completed" },
    } } }));
    expect(activity()).toMatchObject({ startedAtMs: 10, completedAtMs: 30, details: [
      { id: "first" }, { id: "second-1", startedAtMs: 15, completedAtMs: 30 },
    ] });
  });

  it.each([true, false])("matches group times at every live edge (overlapping tools: %s)", async (overlap) => {
    let emit: (event: AgentEvent) => void = () => undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => { emit = listener; return () => undefined; },
      readThread: vi.fn().mockResolvedValue(readThreadResponse({ entries: [], hasPreviousPage: false })),
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi, thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
    }));
    await waitForThreadHydration(result);
    const running = new Set<string>();
    const edges = overlap ? ["+A", "+B", "-B", "-A"] : ["+A", "-A", "+B", "-B"];
    for (const [index, edge] of edges.entries()) {
      const start = edge.startsWith("+");
      const id = edge.slice(1);
      const at = 1000 + index;
      if (start) running.add(id);
      else running.delete(id);
      const item = { id, type: "webSearch", query: id, ...(start ? { startedAtMs: at } : { completedAtMs: at }) };
      act(() => emit({ backend: "codex", notification: {
        method: start ? "item/started" : "item/completed",
        params: { threadId: "thread-1", turnId: "turn-1", item },
      } }));
      const group = result.current.entries[0];
      expect.soft(group?.type === "activity" && [group.status, group.startedAtMs, group.completedAtMs], edge).toEqual([
        running.size ? "in_progress" : "completed", 1000, running.size ? undefined : at,
      ]);
    }
  });

  it("keeps a completed native image view completed when its turn settles", async () => {
    let emit: (event: AgentEvent) => void = () => undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => { emit = listener; return () => undefined; },
      readThread: vi.fn().mockResolvedValue(readThreadResponse({ entries: [], hasPreviousPage: false })),
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi, thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
    }));
    await waitForThreadHydration(result);
    act(() => emit({ backend: "codex", notification: { method: "turn/started", params: {
      threadId: "thread-1", turn: { id: "turn-1", status: "in_progress" },
    } } }));
    const item = { type: "imageView", id: "native-view", path: "/tmp/screenshot.png" };
    act(() => emit({ backend: "codex", notification: { method: "item/started", params: {
      threadId: "thread-1", turnId: "turn-1", item,
    } } }));
    const image = { type: "image" as const, url: "pwragent-image://file/retained", sourceUrl: "file:///tmp/screenshot.png" };
    const completed: AgentEvent = { backend: "codex", rendererImageParts: [image], notification: { method: "item/completed", params: {
      threadId: "thread-1", turnId: "turn-1", item,
    } } };
    act(() => emit(completed));
    act(() => emit(completed));
    act(() => emit({ backend: "codex", notification: { method: "turn/completed", params: {
      threadId: "thread-1", turnId: "turn-1", turn: { id: "turn-1", status: "completed", output: [] },
    } } }));
    await flushReactUpdates();
    const details = result.current.entries.flatMap((entry) => entry.type === "activity" ? entry.details : []);
    expect(details.filter((detail) => detail.id === item.id)).toEqual([
      expect.objectContaining({ status: "completed", images: [image] }),
    ]);
    expect(result.current.activeTurnId).toBeUndefined();
  });

  it("keeps a recovered content-filter block after a later turn's read", async () => {
    // thread/read never carries a block Codex recovered from, so the live
    // entry is its only record. A later turn must not settle it away.
    let emit: (event: AgentEvent) => void = () => undefined;
    const turnOneReply = messageEntry({
      id: "reply-1",
      role: "assistant",
      text: "Here is a permitted alternative.",
      createdAt: 1_500,
    });
    const turnOne = { id: "turn-1", status: "completed" as const, startedAt: 1_000, completedAt: 2_000 };
    const turnTwo = { id: "turn-2", status: "completed" as const, startedAt: 3_000, completedAt: 4_000 };
    const readThread = vi.fn()
      .mockResolvedValueOnce(readThreadResponse({
        entries: [{ ...turnOneReply, turn: turnOne }],
        hasPreviousPage: false,
      }))
      .mockResolvedValue(readThreadResponse({
        entries: [
          { ...turnOneReply, turn: turnOne },
          { ...messageEntry({ id: "reply-2", role: "assistant", text: "Next.", createdAt: 3_500 }), turn: turnTwo },
        ],
        hasPreviousPage: false,
      }));
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => { emit = listener; return () => undefined; },
      readThread,
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi, thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
    }));
    await waitForThreadHydration(result);
    const blockEntry = buildProviderResponseBlockEntry({
      block: "contentFilter",
      turnEnded: false,
      turn: turnOne,
      createdAt: 1_200,
    })!;
    act(() => result.current.upsertLiveTranscriptEntry(blockEntry));

    act(() => emit({ backend: "codex", notification: { method: "turn/started", params: {
      threadId: "thread-1", turn: { id: "turn-2", status: "in_progress" },
    } } }));
    act(() => emit({ backend: "codex", notification: { method: "turn/completed", params: {
      threadId: "thread-1", turnId: "turn-2", turn: { ...turnTwo, output: [] },
    } } }));
    await waitFor(() => {
      expect(result.current.entries.some((entry) => entry.id === "reply-2")).toBe(true);
    });
    await flushReactUpdates();

    expect(result.current.entries.filter((entry) => entry.id === blockEntry.id)).toHaveLength(1);
  });

  it.each(["codex", "claude"] as const)("keeps safe live %s image parts when a completed reply replaces streamed text", async (backend) => {
    let emit: (event: AgentEvent) => void = () => undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => { emit = listener; return () => undefined; },
      readThread: vi.fn().mockResolvedValue({ ...readThreadResponse({ entries: [], hasPreviousPage: false }), backend }),
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi, thread: { ...buildThread({ id: "thread-1", updatedAt: 1_000 }), source: backend },
    }));
    await waitForThreadHydration(result);
    act(() => emit({ backend, notification: { method: "turn/started", params: {
      threadId: "thread-1", turn: { id: "turn-1", status: "in_progress" },
    } } }));
    const image = { type: "image" as const, url: "pwragent-image://file/retained", sourceUrl: "file:///tmp/mockup.png" };
    const event: AgentEvent = { backend, rendererImageParts: [image], notification: { method: "item/completed", params: {
      threadId: "thread-1", turnId: "turn-1", item: { id: "reply", type: "agentMessage", text: "![Mockup](/tmp/mockup.png)" },
    } } };
    act(() => emit(event));
    act(() => emit(event));
    expect(result.current.entries.filter((entry) => entry.id === "reply")).toEqual([
      expect.objectContaining({ parts: [{ type: "text", text: "![Mockup](/tmp/mockup.png)" }, image] }),
    ]);
    expect(result.current.activeTurnId).toBe("turn-1");
  });

  it.each(["partial_answer", "partial", undefined] as const)(
    "retains live %s output through continued tool work until the turn completes",
    async (phase) => {
      let emit: (event: AgentEvent) => void = () => undefined;
      const desktopApi: DesktopApi = {
        onAgentEvent: (listener) => { emit = listener; return () => undefined; },
        readThread: vi.fn().mockResolvedValue(readThreadResponse({
          entries: [], hasPreviousPage: false,
        })),
      };
      const { result } = renderHook(() => useThreadSessionState({
        desktopApi, thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      }));
      await waitForThreadHydration(result);
      act(() => emit({ backend: "codex", notification: {
        method: "turn/started",
        params: { threadId: "thread-1", turn: { id: "turn-1", status: "in_progress" } },
      } }));
      act(() => emit({ backend: "codex", notification: {
        method: "item/completed",
        params: { threadId: "thread-1", turnId: "turn-1", item: {
          id: "partial", type: "agentMessage", phase, text: "Initial result.",
        } },
      } }));
      const partialEntry = result.current.entries.find((entry) => entry.id === "partial");
      if (phase) {
        expect(partialEntry).toMatchObject({ type: "message", phase: "partial" });
      } else {
        expect(partialEntry).not.toHaveProperty("phase");
      }
      expect(result.current.activeTurnId).toBe("turn-1");
      expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBe(true);
      act(() => emit({ backend: "codex", notification: {
        method: "item/started",
        params: { threadId: "thread-1", turnId: "turn-1", item: {
          id: "tool", type: "commandExecution", command: "pwd", status: "inProgress",
        } },
      } }));
      expect(result.current.entries.some((entry) => entry.type === "activity")).toBe(true);
      expect(result.current.activeTurnId).toBe("turn-1");
      act(() => emit({ backend: "codex", notification: {
        method: "item/completed",
        params: { threadId: "thread-1", turnId: "turn-1", item: {
          id: "final", type: "agentMessage", phase: "final_answer", text: "Complete result.",
        } },
      } }));
      expect(result.current.activeTurnId).toBe("turn-1");
      act(() => emit({ backend: "codex", notification: {
        method: "turn/completed",
        params: { threadId: "thread-1", turnId: "turn-1",
          turn: { id: "turn-1", status: "completed", output: [] } },
      } }));
      expect(result.current.activeTurnId).toBeUndefined();
      expect(result.current.entries.filter((entry) =>
        entry.type === "message" && entry.phase === "final",
      )).toEqual([expect.objectContaining({ id: "final", text: "Complete result." })]);
    },
  );

  it("hydrates the Claude context moon without treating occupancy as billed tokens", async () => {
    const response = readThreadResponse({ entries: [], hasPreviousPage: false });
    const desktopApi: DesktopApi = {
      readThread: async () => ({ ...response, backend: "claude", replay: {
        ...response.replay, contextWindow: { usedTokens: 50_000, modelContextWindow: 200_000 },
      } }),
      onAgentEvent: () => () => undefined,
    };
    const thread: NavigationThreadSummary = { ...buildThread({ id: "thread-1", updatedAt: 100 }), source: "claude" };
    const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
    await waitForThreadHydration(result);
    expect(result.current.contextWindow).toMatchObject({ totalTokens: 50_000, modelContextWindow: 200_000, usedPercent: 25 });
    expect(result.current.contextWindow).not.toHaveProperty("cumulativeTotalTokens");
  });

  it("recovers a newer Claude reading from the remote owner and retains it through missing snapshots", async () => {
    const response = { ...readThreadResponse({ entries: [], hasPreviousPage: false }), backend: "claude" as const };
    const target = { scope: "remote" as const, instanceId: "owner" };
    const thread: NavigationThreadSummary = {
      ...buildThread({ id: "thread-1", updatedAt: 100 }), source: "claude",
      federation: { instanceLabel: "Owner", ref: { backend: "claude", threadId: "thread-1", target } },
    };
    let emit: (event: AgentEvent) => void = () => undefined;
    let contextWindow: typeof response.replay.contextWindow = { usedTokens: 580_000, modelContextWindow: 1_000_000 };
    const desktopApi: DesktopApi = {
      readThread: async () => ({ ...response, replay: { ...response.replay, contextWindow } }),
      onAgentEvent: (listener) => { emit = listener; return () => undefined; },
    };
    const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
    await waitForThreadHydration(result);
    expect(result.current.contextWindow?.usedPercent).toBeCloseTo(58);

    contextWindow = { usedTokens: 30_000, modelContextWindow: 1_000_000 };
    act(() => emit({ backend: "claude", federationTarget: target, notification: {
      method: "federation/eventStream/changed", params: { instanceId: target.instanceId, epoch: "reconnected" },
    } }));
    await waitFor(() => expect(result.current.contextWindow?.usedPercent).toBe(3));

    for (const next of [undefined, { usedTokens: -1, modelContextWindow: 1_000_000 }]) {
      contextWindow = next;
      await act(async () => { await result.current.reload(); });
      expect(result.current.contextWindow?.usedPercent).toBe(3);
    }
    act(() => emit({ backend: "claude", federationTarget: target, notification: {
      method: "thread/compacted", params: { threadId: "thread-1", itemId: "compact-1" },
    } }));
    await waitForThreadHydration(result);
    expect(result.current.contextWindow?.usedPercent).toBe(3);
  });

  it.each(["armed", "held", "live update", "older owner"] as const)(
    "reconciles a remote verifying phase with %s after a stream gap",
    async (outcome) => {
      const backend = "acp:antigravity";
      const target = { scope: "remote" as const, instanceId: "owner" };
      const threadId = "thread-1";
      const thread: NavigationThreadSummary = {
        ...buildThread({ id: threadId, updatedAt: 100 }), source: backend,
        federation: { instanceLabel: "Owner", ref: { backend, threadId, target }, capabilities: ["thread_detail", "event_subscriptions"] },
      };
      const response: AppServerReadThreadResponse = { ...readThreadResponse({ entries: [], hasPreviousPage: false }), backend };
      const recovery = Promise.withResolvers<AppServerReadThreadResponse>();
      const readThread = vi.fn().mockResolvedValueOnce(response).mockReturnValue(recovery.promise);
      let emit: (event: AgentEvent) => void = () => undefined;
      const desktopApi: DesktopApi = { readThread, onAgentEvent: (listener) => { emit = listener; return () => undefined; } };
      const send = (notification: AgentEvent["notification"]) => emit({ backend, federationTarget: target, notification });
      const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
      await waitForThreadHydration(result);
      act(() => send({ method: "thread/autoCompaction/updated", params: { threadId, phase: "verifying" } }));
      expect(result.current.autoCompaction?.phase).toBe("verifying");

      act(() => send({ method: "federation/eventStream/changed", params: { instanceId: target.instanceId, epoch: "reconnected" } }));
      await waitFor(() => expect(readThread).toHaveBeenCalledTimes(2));
      const expected = outcome === "live update" ? "held" : outcome === "older owner" ? undefined : outcome;
      if (outcome === "live update") {
        act(() => send({ method: "thread/autoCompaction/updated", params: { threadId, phase: "held" } }));
      }
      await act(async () => {
        recovery.resolve({
          ...response,
          autoCompaction: outcome === "older owner" ? undefined : { threadId, phase: outcome === "live update" ? "verifying" : outcome },
        });
      });
      act(() => send({ method: "thread/contextWindow/updated", params: { threadId, usedTokens: 30_000, modelContextWindow: 1_000_000 } }));
      expect(result.current.contextWindow?.usedPercent).toBe(3);
      expect(result.current.autoCompaction?.phase).toBe(expected);
    },
  );

  it("keeps a racing Claude live reading until a stream gap revalidates the owner's newer reading", async () => {
    const target = { scope: "remote" as const, instanceId: "owner" };
    const thread: NavigationThreadSummary = {
      ...buildThread({ id: "thread-1", updatedAt: 100 }), source: "claude",
      federation: { instanceLabel: "Owner", ref: { backend: "claude", threadId: "thread-1", target } },
    };
    const response = { ...readThreadResponse({ entries: [], hasPreviousPage: false }), backend: "claude" as const, replayRevision: "rev-1" };
    const initialRead = Promise.withResolvers<AppServerReadThreadResponse>();
    const readThread = vi.fn().mockReturnValueOnce(initialRead.promise).mockResolvedValue({ ...response, unchanged: true });
    let emit: (event: AgentEvent) => void = () => undefined;
    const desktopApi: DesktopApi = { readThread, onAgentEvent: (listener) => { emit = listener; return () => undefined; } };
    const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
    await waitFor(() => expect(readThread).toHaveBeenCalledOnce());
    act(() => emit({ backend: "claude", federationTarget: target, notification: {
      method: "thread/contextWindow/updated", params: { threadId: "thread-1", usedTokens: 90_000, modelContextWindow: 1_000_000 },
    } }));
    await act(async () => initialRead.resolve({ ...response, replay: {
      ...response.replay, contextWindow: { usedTokens: 580_000, modelContextWindow: 1_000_000 },
    } }));
    await waitForThreadHydration(result);
    expect(result.current.contextWindow?.usedPercent).toBe(9);
    await act(async () => { await result.current.reload(); });
    expect(result.current.contextWindow?.usedPercent).toBe(9);

    await act(async () => emit({ backend: "claude", federationTarget: target, notification: {
      method: "federation/eventStream/changed", params: { instanceId: target.instanceId, epoch: "gap" },
    } }));
    expect(readThread).toHaveBeenLastCalledWith(expect.objectContaining({ knownRevision: "rev-1" }));
    expect(result.current.contextWindow?.totalTokens).toBe(580_000);
  });

  it("reuses an unchanged remote owner page without clearing transcript or pagination", async () => {
    const initial = {
      ...readThreadResponse({
        entries: [{ type: "message", id: "message", role: "assistant", text: "Keep this complete message." }],
        hasPreviousPage: true,
      }),
      replayRevision: "revision-1",
    };
    const readThread = vi.fn().mockResolvedValueOnce(initial).mockResolvedValue({
      backend: "codex", threadId: "thread-1", fetchedAt: 200,
      replayRevision: "revision-1", unchanged: true,
      replay: { entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
    });
    const desktopApi: DesktopApi = { readThread, onAgentEvent: () => () => undefined };
    const thread: NavigationThreadSummary = {
      ...buildThread({ id: "thread-1", updatedAt: 100 }),
      federation: {
        instanceLabel: "Owner", ref: {
          backend: "codex", threadId: "thread-1", target: { scope: "remote", instanceId: "owner" },
        },
      },
    };
    const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
    await waitForThreadHydration(result);
    await act(async () => { await result.current.reload(); });
    expect(readThread.mock.calls[0]![0]).toMatchObject({ knownRevision: "" });
    expect(readThread.mock.calls[1]![0]).toMatchObject({ knownRevision: "revision-1" });
    expect(result.current.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "message", text: "Keep this complete message." }),
    ]));
    expect(result.current.response?.replay.pagination).toEqual(initial.replay.pagination);
    expect(result.current.error).toBeUndefined();
  });

  afterEach(async () => {
    await flushReactUpdates();
    vi.restoreAllMocks();
  });

  it("keeps the first successful thread-read duration across later hydrations", async () => {
    let readCount = 0;
    const readThread = vi.fn(async () => {
      readCount += 1;
      return readThreadResponse({
        entries: [],
        fetchedAt: readCount,
        hasPreviousPage: false,
        readDurationMs: readCount === 1 ? 725 : 12,
      });
    });
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const { result, rerender } = renderHook(
      ({ updatedAt }) =>
        useThreadSessionState({
          desktopApi,
          thread: buildThread({ id: "thread-1", updatedAt }),
        }),
      { initialProps: { updatedAt: 1_000 } },
    );

    await waitFor(() => {
      expect(result.current.initialLoadDurationMs).toBe(725);
    });

    rerender({ updatedAt: 2_000 });
    await waitFor(() => {
      expect(result.current.response?.fetchedAt).toBe(2);
    });
    expect(readThread).toHaveBeenCalledTimes(2);
    expect(result.current.initialLoadDurationMs).toBe(725);
  });

  it("keeps transcript thinking scoped to the parent while navigation can show worker activity", async () => {
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread: vi.fn(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        threadStatus: "idle" as const,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: { ...buildThread({ id: "thread-1", updatedAt: 1_000 }), hasActiveSubAgent: true },
      })
    );
    await flushReactUpdates();

    expect(result.current.threadBusy).toBe(false);

    act(() => {
      result.current.setPendingStatusText("Thinking");
    });

    expect(result.current.threadBusy).toBe(true);
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBe(true);

    act(() => {
      result.current.setPendingStatusText(undefined);
    });

    expect(result.current.threadBusy).toBe(false);
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();
  });

  it("uses a bounded initial thread history limit when configured", async () => {
    const readThread = vi.fn(async ({ backend, threadId }) => ({
      backend: backend ?? "codex",
      fetchedAt: Date.now(),
      threadId,
      threadStatus: "idle" as const,
      replay: {
        entries: [],
        messages: [],
        pagination: {
          supportsPagination: true,
          hasPreviousPage: true,
          previousCursor: "entry-1",
        },
      },
    }));
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);
    expect(readThread).toHaveBeenCalledWith({
      display: { resource: "transcript", deferReasoningBodies: true, deferCommandOutput: true },
      backend: "codex",
      limit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
      threadId: "thread-1",
    });
  });

  it("preserves known message times in both transcript views after an untimed refresh", async () => {
    const entries = [
      messageEntry({ id: "early", text: "Starting.", createdAt: 1_000 }),
      messageEntry({ id: "late", text: "Three hours later.", createdAt: 10_801_000 }),
    ];
    const readThread = vi.fn()
      .mockResolvedValueOnce(readThreadResponse({ entries, hasPreviousPage: false }))
      .mockResolvedValueOnce(readThreadResponse({
        entries: entries.map(({ createdAt: _createdAt, ...entry }) => entry),
        fetchedAt: 2_000,
        hasPreviousPage: false,
      }));
    const desktopApi: DesktopApi = { onAgentEvent: () => () => undefined, readThread };
    const { result, rerender } = renderHook(
      ({ updatedAt }: { updatedAt: number }) => useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt }),
      }),
      { initialProps: { updatedAt: 1_000 } },
    );
    await waitForThreadHydration(result);
    rerender({ updatedAt: 2_000 });
    await waitFor(() => expect(readThread).toHaveBeenCalledTimes(2));
    await waitFor(() => {
      expect(result.current.response?.fetchedAt).toBe(2_000);
      expect(result.current.entries.map((entry) => entry.createdAt)).toEqual([1_000, 10_801_000]);
      expect(result.current.response?.replay.messages.map((message) => message.createdAt)).toEqual([1_000, 10_801_000]);
    });
  });

  it("treats two windows of a single turn as separate reads with explicit holes", async () => {
    const target = { scope: "remote" as const, instanceId: "owner" };
    const thread: NavigationThreadSummary = {
      ...buildThread({ id: "thread-1", updatedAt: 100 }),
      federation: { instanceLabel: "Owner", ref: { backend: "codex", threadId: "thread-1", target } },
    };
    function page(id: string, createdAt: number) {
      const result = readThreadResponse({
        entries: [{ ...messageEntry({ id, createdAt, text: id }), turn: { id: "one-turn", status: "completed" } }],
        hasPreviousPage: true, previousCursor: "pwf3:window:" + id,
      });
      result.replay.pagination.window = { membership: id, deferred: id === "new", fragments: [] };
      return result;
    }
    const readThread = vi.fn()
      .mockResolvedValueOnce(page("new", 301))
      .mockResolvedValueOnce(page("older", 102))
      .mockResolvedValueOnce(page("jump", 600))
      .mockResolvedValueOnce(readThreadResponse({ entries: [messageEntry({ id: "full", createdAt: 601, text: "full" })],
        hasPreviousPage: false }));
    const desktopApi: DesktopApi = { onAgentEvent: () => () => undefined, readThread };
    const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
    await waitForThreadHydration(result);
    expect(readThread.mock.calls[0]?.[0].display.deferActivityDetails).toBe(true);
    expect(readThread).toHaveBeenCalledTimes(1);
    await act(async () => { await result.current.loadOlder(); });
    expect(result.current.entries.map(e => e.id)).toEqual(["older", "new"]);
    expect(readThread.mock.calls[1]?.[0].before).toBe("pwf3:window:new");
    expect(result.current.response?.replay.pagination.window?.deferred).toBe(true);
    await act(async () => { await result.current.reload(); });
    expect(result.current.entries.map(e => e.id)).toEqual(["jump"]);
    expect(result.current.response?.replay.pagination.previousCursor).toBe("pwf3:window:jump");
    await act(async () => { await result.current.loadDetails(); });
    expect(readThread.mock.calls[3]?.[0].display.deferActivityDetails).toBeUndefined();
    expect(result.current.entries.map(e => e.id)).toEqual(["full"]);
    expect(readThread).toHaveBeenCalledTimes(4);
  });

  it("preserves loaded older transcript pages across limited refreshes", async () => {
    const initialTail = readThreadResponse({
      entries: [
        messageEntry({ id: "recent-1", text: "Recent 1", createdAt: 300 }),
        messageEntry({ id: "recent-2", text: "Recent 2", createdAt: 400 }),
      ],
      hasPreviousPage: true,
      previousCursor: "older-page",
    });
    const olderPage = readThreadResponse({
      entries: [
        messageEntry({ id: "older-1", text: "Older 1", createdAt: 100 }),
        messageEntry({ id: "older-2", text: "Older 2", createdAt: 200 }),
      ],
      hasPreviousPage: true,
      previousCursor: "oldest-page",
    });
    const refreshedTail = readThreadResponse({
      entries: [
        messageEntry({ id: "recent-1", text: "Recent 1", createdAt: 300 }),
        messageEntry({ id: "recent-2", text: "Recent 2", createdAt: 400 }),
        messageEntry({ id: "recent-3", text: "Recent 3", createdAt: 500 }),
      ],
      hasPreviousPage: true,
      previousCursor: "older-page-again",
    });
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(initialTail)
      .mockResolvedValueOnce(olderPage)
      .mockResolvedValueOnce(refreshedTail);
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const { result, rerender } = renderHook(
      ({ updatedAt }: { updatedAt: number }) =>
        useThreadSessionState({
          desktopApi,
          initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
          thread: buildThread({ id: "thread-1", updatedAt }),
        }),
      {
        initialProps: { updatedAt: 1_000 },
      }
    );

    await waitForThreadHydration(result);
    expect(transcriptLabels(result.current.entries)).toEqual([
      "message:Recent 1",
      "message:Recent 2",
    ]);

    await act(async () => {
      await result.current.loadOlder();
    });

    expect(readThread).toHaveBeenNthCalledWith(2, {
      display: { resource: "transcript", deferReasoningBodies: true },
      backend: "codex",
      before: "older-page",
      limit: THREAD_HISTORY_PAGE_LIMIT,
      threadId: "thread-1",
    });
    await waitFor(() => {
      expect(transcriptLabels(result.current.entries)).toEqual([
        "message:Older 1",
        "message:Older 2",
        "message:Recent 1",
        "message:Recent 2",
      ]);
    });
    expect(result.current.response?.replay.pagination.previousCursor).toBe(
      "oldest-page"
    );

    rerender({ updatedAt: 2_000 });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(3);
    });

    expect(readThread).toHaveBeenLastCalledWith({
      display: { resource: "transcript", deferReasoningBodies: true, deferCommandOutput: true },
      backend: "codex",
      limit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
      threadId: "thread-1",
    });
    await waitFor(() => {
      expect(transcriptLabels(result.current.entries)).toEqual([
        "message:Older 1",
        "message:Older 2",
        "message:Recent 1",
        "message:Recent 2",
        "message:Recent 3",
      ]);
    });
    expect(result.current.response?.replay.pagination.previousCursor).toBe(
      "oldest-page"
    );
  });

  it("keeps completed remote turns ordered when a bounded refresh advances past them", async () => {
    const publishedTurn = {
      id: "published-turn",
      status: "completed" as const,
      startedAt: 200,
      completedAt: 500,
    };
    const repairTurn = {
      id: "repair-turn",
      status: "completed" as const,
      startedAt: 600,
      completedAt: 900,
    };
    const ciTurn = {
      id: "ci-turn",
      status: "completed" as const,
      startedAt: 1_000,
      completedAt: 1_100,
    };
    const repairUsage: AppServerThreadActivityEntry = {
      type: "activity",
      id: "repair-usage",
      summary: "Turn usage: repair",
      createdAt: 901,
      details: [],
      turn: repairTurn,
    };
    const initialTail = readThreadResponse({
      entries: [
        {
          type: "activity",
          id: "published-diff",
          summary: "Edited 2 files",
          createdAt: 300,
          details: [],
          turn: publishedTurn,
        },
        {
          ...messageEntry({
            id: "published-final",
            text: "Draft PR created",
            createdAt: 500,
          }),
          phase: "final" as const,
          turn: publishedTurn,
        },
        {
          type: "review",
          id: "review-start",
          review: "changes against origin/main",
          displayText: "Review changes against origin/main",
          turn: {
            id: "review-turn",
            status: "completed" as const,
            startedAt: 550,
            completedAt: 590,
          },
        },
        {
          type: "review",
          id: "review-result",
          review: "The release workflow is blocked.",
          createdAt: 590,
          turn: {
            id: "review-turn",
            status: "completed" as const,
            startedAt: 550,
            completedAt: 590,
          },
        },
        repairUsage,
      ],
      hasPreviousPage: true,
      previousCursor: "published-diff",
    });
    const olderPage = readThreadResponse({
      entries: [
        {
          ...messageEntry({
            id: "older-history",
            text: "Older history",
            createdAt: 100,
          }),
          turn: {
            id: "older-turn",
            status: "completed" as const,
          },
        },
      ],
      hasPreviousPage: false,
    });
    const refreshedTail = readThreadResponse({
      entries: [
        repairUsage,
        {
          ...messageEntry({
            id: "ci-notification",
            role: "user",
            text: "CI failed",
            createdAt: 1_000,
          }),
          turn: ciTurn,
        },
        {
          ...messageEntry({
            id: "ci-final",
            text: "Auto-fix is already active",
            createdAt: 1_100,
          }),
          phase: "final" as const,
          turn: ciTurn,
        },
      ],
      hasPreviousPage: true,
      previousCursor: "repair-usage",
    });
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(initialTail)
      .mockResolvedValueOnce(olderPage)
      .mockResolvedValueOnce(refreshedTail);
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const remoteThread = (updatedAt: number): NavigationThreadSummary => ({
      ...buildThread({ id: "thread-1", updatedAt }),
      federation: {
        ref: {
          backend: "codex",
          target: {
            scope: "remote",
            instanceId: "owner-m5",
          },
          threadId: "thread-1",
        },
        instanceLabel: "Remote M5",
        capabilities: ["thread_detail"],
      },
    });
    const { result, rerender } = renderHook(
      ({ selectedThread }: { selectedThread?: NavigationThreadSummary }) =>
        useThreadSessionState({
          desktopApi,
          initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
          thread: selectedThread,
        }),
      {
        initialProps: {
          selectedThread: remoteThread(1_000) as NavigationThreadSummary | undefined,
        },
      },
    );

    await waitForThreadHydration(result);
    await act(async () => {
      await result.current.loadOlder();
    });

    // Reproduce leaving the mounted thread and selecting it again after the
    // owner advances. The retained session survives this temporary unmount.
    rerender({ selectedThread: undefined });
    rerender({ selectedThread: remoteThread(2_000) });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(3);
    });
    await waitFor(() => {
      expect(result.current.response?.replay.entries.map((entry) => entry.id)).toEqual([
        "older-history",
        "published-diff",
        "published-final",
        "review-start",
        "review-result",
        "repair-usage",
        "ci-notification",
        "ci-final",
      ]);
    });
    expect(result.current.response?.replay.messages.map((message) => message.id)).toEqual([
      "older-history",
      "published-final",
      "ci-notification",
      "ci-final",
    ]);
    expect(readThread).toHaveBeenLastCalledWith(expect.objectContaining({
      federationTarget: {
        scope: "remote",
        instanceId: "owner-m5",
      },
      limit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
      threadId: "thread-1",
    }));
  });

  it("restarts history at a newest page that shares no turn with the loaded tail", async () => {
    const initialTail = readThreadResponse({
      entries: [
        {
          ...messageEntry({
            id: "completed-old-turn",
            text: "Completed old turn",
            createdAt: 200,
          }),
          turn: {
            id: "old-turn",
            status: "completed" as const,
            completedAt: 200,
          },
        },
      ],
      hasPreviousPage: true,
      previousCursor: "completed-old-turn",
    });
    const olderPage = readThreadResponse({
      entries: [
        messageEntry({
          id: "older-history",
          text: "Older history",
          createdAt: 100,
        }),
      ],
      hasPreviousPage: false,
    });
    const refreshedTail = readThreadResponse({
      entries: [
        {
          ...messageEntry({
            id: "new-turn",
            text: "New turn",
            createdAt: 300,
          }),
          turn: {
            id: "new-turn",
            status: "completed" as const,
            completedAt: 300,
          },
        },
      ],
      hasPreviousPage: true,
      previousCursor: "new-turn",
    });
    // The page before the refreshed tail's cursor. It overlaps the old tail,
    // and carries the turn that neither the old tail nor the new page held.
    const gapPage = readThreadResponse({
      entries: [
        {
          ...messageEntry({
            id: "completed-old-turn",
            text: "Completed old turn",
            createdAt: 200,
          }),
          turn: {
            id: "old-turn",
            status: "completed" as const,
            completedAt: 200,
          },
        },
        {
          ...messageEntry({
            id: "omitted-turn",
            text: "Omitted turn",
            createdAt: 250,
          }),
          turn: {
            id: "omitted-turn",
            status: "completed" as const,
            completedAt: 250,
          },
        },
      ],
      hasPreviousPage: true,
      previousCursor: "completed-old-turn",
    });
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(initialTail)
      .mockResolvedValueOnce(olderPage)
      .mockResolvedValueOnce(refreshedTail)
      .mockResolvedValueOnce(gapPage)
      .mockResolvedValueOnce(olderPage);
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const { result, rerender } = renderHook(
      ({ updatedAt }: { updatedAt: number }) =>
        useThreadSessionState({
          desktopApi,
          initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
          thread: buildThread({ id: "thread-1", updatedAt }),
        }),
      { initialProps: { updatedAt: 1_000 } },
    );

    await waitForThreadHydration(result);
    await act(async () => {
      await result.current.loadOlder();
    });
    rerender({ updatedAt: 2_000 });

    // Turns between the old tail and the new page are covered by no loaded
    // page. Keeping the old rows above the new page would hide that gap.
    await waitFor(() => {
      expect(result.current.response?.replay.entries.map((entry) => entry.id)).toEqual([
        "new-turn",
      ]);
    });
    expect(result.current.response?.replay.pagination).toMatchObject({
      hasPreviousPage: true,
      previousCursor: "new-turn",
    });

    await act(async () => {
      await result.current.loadOlder();
    });
    expect(readThread).toHaveBeenLastCalledWith(expect.objectContaining({ before: "new-turn" }));
    await act(async () => {
      await result.current.loadOlder();
    });
    expect(readThread).toHaveBeenLastCalledWith(expect.objectContaining({ before: "completed-old-turn" }));
    expect(result.current.response?.replay.entries.map((entry) => entry.id)).toEqual([
      "older-history",
      "completed-old-turn",
      "omitted-turn",
      "new-turn",
    ]);
  });

  it("keeps an omitted completed turn between refreshed anchors", async () => {
    const completedMessage = (
      id: string,
      text: string,
      createdAt: number,
    ): AppServerThreadMessageEntry => ({
      ...messageEntry({ id, text, createdAt }),
      turn: {
        id: `${id}-turn`,
        status: "completed" as const,
        completedAt: createdAt,
      },
    });
    const firstAnchor = completedMessage("first-anchor", "First anchor", 200);
    const lastAnchor = completedMessage("last-anchor", "Last anchor", 400);
    const initialTail = readThreadResponse({
      entries: [
        firstAnchor,
        completedMessage("omitted-middle", "Omitted middle", 300),
        lastAnchor,
      ],
      hasPreviousPage: true,
      previousCursor: "first-anchor",
    });
    const olderPage = readThreadResponse({
      entries: [
        messageEntry({
          id: "older-history",
          text: "Older history",
          createdAt: 100,
        }),
      ],
      hasPreviousPage: false,
    });
    const refreshedTail = readThreadResponse({
      entries: [
        firstAnchor,
        lastAnchor,
        completedMessage("new-tail", "New tail", 500),
      ],
      hasPreviousPage: true,
      previousCursor: "first-anchor",
    });
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(initialTail)
      .mockResolvedValueOnce(olderPage)
      .mockResolvedValueOnce(refreshedTail);
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const { result, rerender } = renderHook(
      ({ updatedAt }: { updatedAt: number }) =>
        useThreadSessionState({
          desktopApi,
          initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
          thread: buildThread({ id: "thread-1", updatedAt }),
        }),
      { initialProps: { updatedAt: 1_000 } },
    );

    await waitForThreadHydration(result);
    await act(async () => {
      await result.current.loadOlder();
    });
    rerender({ updatedAt: 2_000 });

    await waitFor(() => {
      expect(result.current.response?.replay.entries.map((entry) => entry.id)).toEqual([
        "older-history",
        "first-anchor",
        "omitted-middle",
        "last-anchor",
        "new-tail",
      ]);
    });
  });

  it("retains a genuinely newer completed turn after a lagging refresh", async () => {
    const anchor = {
      ...messageEntry({
        id: "refresh-anchor",
        text: "Refresh anchor",
        createdAt: 200,
      }),
      turn: {
        id: "anchor-turn",
        status: "completed" as const,
        completedAt: 200,
      },
    };
    const initialTail = readThreadResponse({
      entries: [
        anchor,
        {
          ...messageEntry({
            id: "newer-live-turn",
            text: "Newer live turn",
            createdAt: 300,
          }),
          turn: {
            id: "newer-turn",
            status: "completed" as const,
            completedAt: 300,
          },
        },
      ],
      hasPreviousPage: true,
      previousCursor: "refresh-anchor",
    });
    const olderPage = readThreadResponse({
      entries: [
        messageEntry({
          id: "older-history",
          text: "Older history",
          createdAt: 100,
        }),
      ],
      hasPreviousPage: false,
    });
    const staleTail = readThreadResponse({
      entries: [anchor],
      hasPreviousPage: true,
      previousCursor: "refresh-anchor",
    });
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(initialTail)
      .mockResolvedValueOnce(olderPage)
      .mockResolvedValueOnce(staleTail);
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const { result, rerender } = renderHook(
      ({ updatedAt }: { updatedAt: number }) =>
        useThreadSessionState({
          desktopApi,
          initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
          thread: buildThread({ id: "thread-1", updatedAt }),
        }),
      { initialProps: { updatedAt: 1_000 } },
    );

    await waitForThreadHydration(result);
    await act(async () => {
      await result.current.loadOlder();
    });
    rerender({ updatedAt: 2_000 });

    await waitFor(() => {
      expect(result.current.response?.replay.entries.map((entry) => entry.id)).toEqual([
        "older-history",
        "refresh-anchor",
        "newer-live-turn",
      ]);
    });
  });

  it("stitches many older pages without weakening exact-id overlap rules", async () => {
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(readThreadResponse({
        entries: [
          messageEntry({
            id: "tail",
            text: "Authoritative tail",
            createdAt: 500,
          }),
        ],
        hasPreviousPage: true,
        previousCursor: "page-1",
      }))
      .mockResolvedValueOnce(readThreadResponse({
        entries: [
          messageEntry({ id: "page-1", text: "Repeated", createdAt: 400 }),
          messageEntry({ id: "tail", text: "Stale tail", createdAt: 500 }),
        ],
        hasPreviousPage: true,
        previousCursor: "page-2",
      }))
      .mockResolvedValueOnce(readThreadResponse({
        entries: [
          messageEntry({ id: "page-2", text: "Repeated", createdAt: 300 }),
          messageEntry({ id: "page-1", text: "Stale page 1", createdAt: 400 }),
        ],
        hasPreviousPage: true,
        previousCursor: "page-3",
      }))
      .mockResolvedValueOnce(readThreadResponse({
        entries: [
          messageEntry({ id: "page-3", text: "Oldest", createdAt: 200 }),
        ],
        hasPreviousPage: false,
      }));
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);
    for (let pageIndex = 0; pageIndex < 3; pageIndex += 1) {
      await act(async () => {
        await result.current.loadOlder();
      });
    }

    expect(result.current.entries.map((entry) => entry.id)).toEqual([
      "page-3",
      "page-2",
      "page-1",
      "tail",
    ]);
    expect(transcriptLabels(result.current.entries)).toEqual([
      "message:Oldest",
      "message:Repeated",
      "message:Repeated",
      "message:Authoritative tail",
    ]);
    expect(result.current.messages.map((message) => message.id)).toEqual([
      "page-3",
      "page-2",
      "page-1",
      "tail",
    ]);
    expect(result.current.response?.replay.pagination.hasPreviousPage).toBe(false);
  });

  it("keeps hook-level paging linear and live appends independent of retained history", async () => {
    const pageCount = 100;
    const entriesPerPage = 50;
    let retainedEntryClassificationReads = 0;
    const retainedEntry = (
      id: string,
      createdAt: number,
    ): AppServerThreadEntry =>
      new Proxy(
        messageEntry({ id, text: id, createdAt }),
        {
          get(target, property, receiver) {
            if (property === "type") {
              retainedEntryClassificationReads += 1;
            }
            return Reflect.get(target, property, receiver);
          },
        },
      );
    const responses = [
      readThreadResponse({
        entries: [messageEntry({ id: "tail", text: "Tail", createdAt: 10_000 })],
        hasPreviousPage: true,
        previousCursor: "page-0",
      }),
      ...Array.from({ length: pageCount }, (_value, pageIndex) =>
        readThreadResponse({
          entries: Array.from({ length: entriesPerPage }, (_entry, entryIndex) =>
            retainedEntry(
              `history-${pageIndex}-${entryIndex}`,
              5_000 - pageIndex * entriesPerPage - entryIndex,
            )
          ),
          hasPreviousPage: pageIndex + 1 < pageCount,
          ...(pageIndex + 1 < pageCount
            ? { previousCursor: `page-${pageIndex + 1}` }
            : {}),
        })
      ),
    ];
    retainedEntryClassificationReads = 0;
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread: vi.fn(async () => responses.shift()!),
    };
    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);
    for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
      await act(async () => {
        await result.current.loadOlder();
      });
    }

    const pagingClassificationReads = retainedEntryClassificationReads;
    expect(result.current.entries.map((entry) => entry.id)).toHaveLength(5_001);
    retainedEntryClassificationReads = 0;

    for (let liveIndex = 0; liveIndex < 100; liveIndex += 1) {
      act(() => {
        result.current.upsertLiveTranscriptEntry(messageEntry({
          id: `live-${liveIndex}`,
          text: `Live ${liveIndex}`,
          createdAt: 20_000 + liveIndex,
        }));
      });
      expect(result.current.entries.slice(-1)[0]?.id).toBe(`live-${liveIndex}`);
    }

    const loadedEntries = pageCount * entriesPerPage;
    const legacyTriangularHistorySlots =
      entriesPerPage * pageCount * (pageCount + 1) / 2;
    // The same generated hook harness measured these exact formulas at
    // pre-#1625 9eb1ce533 and #1625 d418e6335, respectively.
    const pre1625HookPagingClassificationReads =
      5 * legacyTriangularHistorySlots;
    const pre1625HookLiveClassificationReads = 4 * loadedEntries * 100;
    const pr1625HookPagingClassificationReads =
      loadedEntries + 3 * legacyTriangularHistorySlots;
    const pr1625HookLiveClassificationReads = 3 * loadedEntries * 100;
    expect({
      legacyTriangularHistorySlots,
      liveAppendClassificationReads: retainedEntryClassificationReads,
      loadedEntries,
      pagingClassificationReads,
      pre1625HookLiveClassificationReads,
      pre1625HookPagingClassificationReads,
      pr1625HookLiveClassificationReads,
      pr1625HookPagingClassificationReads,
    }).toEqual({
      legacyTriangularHistorySlots: 252_500,
      liveAppendClassificationReads: 0,
      loadedEntries: 5_000,
      // One classification builds replay messages and one builds the compact
      // review summary. Neither revisits a page after it has been retained.
      pagingClassificationReads: 10_000,
      pre1625HookLiveClassificationReads: 2_000_000,
      pre1625HookPagingClassificationReads: 1_262_500,
      pr1625HookLiveClassificationReads: 1_500_000,
      pr1625HookPagingClassificationReads: 762_500,
    });
  });

  it("streams tool items into one live row without re-merging the tail for each item", async () => {
    const tailEntryCount = 200;
    let tailEntryReads = 0;
    const completedTurn = { id: "turn-0", status: "completed" as const };
    const tailEntry = (index: number): AppServerThreadEntry =>
      new Proxy(
        { ...messageEntry({ id: `tail-${index}`, text: `Tail ${index}`, createdAt: 1_000 + index }), turn: completedTurn },
        {
          get(target, property, receiver) {
            if (property === "type") {
              tailEntryReads += 1;
            }
            return Reflect.get(target, property, receiver);
          },
        },
      );
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: vi.fn(async () => readThreadResponse({
        entries: Array.from({ length: tailEntryCount }, (_value, index) => tailEntry(index)),
        hasPreviousPage: false,
      })),
    };
    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );
    await waitForThreadHydration(result);
    const toolItem = (index: number) => agentEventHandler?.({
      backend: "codex",
      notification: {
        method: "item/started",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            id: `read-${index}`,
            type: "commandExecution",
            command: `sed -n '1,40p' src/file-${index}.ts`,
            commandActions: [{ type: "read", path: `src/file-${index}.ts` }],
          },
        },
      },
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
        },
      });
      toolItem(0);
      toolItem(1);
    });
    expect(result.current.entries.at(-1)?.id).toBe("live-tools-turn-1-1");
    tailEntryReads = 0;

    const streamedItems = 20;
    act(() => {
      for (let index = 2; index < 2 + streamedItems; index += 1) {
        toolItem(index);
      }
    });

    const liveRow = result.current.entries.at(-1);
    expect(liveRow?.id).toBe("live-tools-turn-1-1");
    expect(liveRow?.type === "activity" ? liveRow.details : []).toHaveLength(2 + streamedItems);
    // One render reads the tail a fixed number of times (2,200 reads here).
    // Re-merging it for each streamed item added 1,200 reads per item:
    // 26,200 for these 20.
    expect(tailEntryReads).toBeLessThan(tailEntryCount * streamedItems);
  });

  it("keeps latest-page refresh work linear in retained tail entries", async () => {
    const tailEntryCount = 100;
    const turn = {
      id: "large-live-turn",
      status: "completed" as const,
      startedAt: 1_000,
      completedAt: 2_000,
    };
    let retainedTailIdReads = 0;
    const retainedTail = Array.from(
      { length: tailEntryCount },
      (_value, index): AppServerThreadEntry =>
        new Proxy(
          {
            ...messageEntry({
              id: `tail-${index}`,
              text: `Tail ${index}`,
              createdAt: 1_000 + index,
            }),
            turn,
          },
          {
            get(target, property, receiver) {
              if (property === "id") {
                retainedTailIdReads += 1;
              }
              return Reflect.get(target, property, receiver);
            },
          },
        ),
    );
    const refreshedTail = [
      ...Array.from({ length: tailEntryCount - 1 }, (_value, index) => ({
        ...messageEntry({
          id: `tail-${index + 1}`,
          text: `Tail ${index + 1}`,
          createdAt: 1_001 + index,
        }),
        turn,
      })),
      {
        ...messageEntry({
          id: "tail-new",
          text: "Newest tail entry",
          createdAt: 2_000,
        }),
        turn,
      },
    ];
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(readThreadResponse({
        entries: retainedTail,
        hasPreviousPage: true,
        previousCursor: "older",
      }))
      .mockResolvedValueOnce(readThreadResponse({
        entries: [messageEntry({
          id: "older-history",
          text: "Older history",
          createdAt: 500,
        })],
        hasPreviousPage: false,
      }))
      .mockResolvedValueOnce(readThreadResponse({
        entries: refreshedTail,
        hasPreviousPage: true,
        previousCursor: "tail-1",
      }));
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const { result, rerender } = renderHook(
      ({ updatedAt }: { updatedAt: number }) =>
        useThreadSessionState({
          desktopApi,
          initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
          thread: buildThread({ id: "thread-1", updatedAt }),
        }),
      { initialProps: { updatedAt: 1_000 } },
    );

    await waitForThreadHydration(result);
    await act(async () => {
      await result.current.loadOlder();
    });
    retainedTailIdReads = 0;
    rerender({ updatedAt: 2_000 });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(3);
    });
    await waitFor(() => {
      expect(result.current.response?.replay.entries.at(-1)?.id).toBe("tail-new");
    });
    // Before the indexed refresh match, this harness read retained IDs 20,607
    // times. Keep enough slack for React's async observation without allowing
    // the prior tail² scan back into the append path.
    expect(retainedTailIdReads).toBeLessThanOrEqual(tailEntryCount * 8);
  });

  it("keeps changed-id refresh matching linear in retained tail entries", async () => {
    const tailEntryCount = 50;
    const turn = {
      id: "changed-id-turn",
      status: "completed" as const,
      startedAt: 1_000,
      completedAt: 2_000,
    };
    let retainedTailIdReads = 0;
    const retainedTail = Array.from(
      { length: tailEntryCount },
      (_value, index): AppServerThreadEntry =>
        new Proxy(
          {
            ...messageEntry({
              id: `retained-${index}`,
              text: `Unique message ${index}`,
              createdAt: 1_000 + index,
            }),
            turn,
          },
          {
            get(target, property, receiver) {
              if (property === "id") {
                retainedTailIdReads += 1;
              }
              return Reflect.get(target, property, receiver);
            },
          },
        ),
    );
    const refreshedTail = Array.from(
      { length: tailEntryCount },
      (_value, index): AppServerThreadEntry => ({
        ...messageEntry({
          id: `fresh-${index}`,
          text: `Unique message ${index}`,
          createdAt: 1_000 + index,
        }),
        turn,
      }),
    );
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(readThreadResponse({
        entries: retainedTail,
        hasPreviousPage: true,
        previousCursor: "older",
      }))
      .mockResolvedValueOnce(readThreadResponse({
        entries: [messageEntry({
          id: "older-history",
          text: "Older history",
          createdAt: 500,
        })],
        hasPreviousPage: false,
      }))
      .mockResolvedValueOnce(readThreadResponse({
        entries: refreshedTail,
        hasPreviousPage: true,
        previousCursor: "fresh-0",
      }));
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const { result, rerender } = renderHook(
      ({ updatedAt }: { updatedAt: number }) =>
        useThreadSessionState({
          desktopApi,
          initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
          thread: buildThread({ id: "thread-1", updatedAt }),
        }),
      { initialProps: { updatedAt: 1_000 } },
    );

    await waitForThreadHydration(result);
    await act(async () => {
      await result.current.loadOlder();
    });
    retainedTailIdReads = 0;
    rerender({ updatedAt: 2_000 });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(3);
    });
    await waitFor(() => {
      expect(result.current.response?.replay.entries.map((entry) => entry.id)).toEqual([
        "older-history",
        ...Array.from({ length: tailEntryCount }, (_value, index) => `fresh-${index}`),
      ]);
    });
    // The full-tail fallback read 6,425 retained IDs here. Unique logical
    // buckets reduce that to 350 while leaving room for async observation.
    expect(retainedTailIdReads).toBeLessThanOrEqual(tailEntryCount * 12);
  });

  it("keeps batched live optimistic appends linear in prior tail entries", async () => {
    const liveEntryCount = 100;
    let liveEntryIdReads = 0;
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread: vi.fn(async () => readThreadResponse({
        entries: [],
        hasPreviousPage: false,
        supportsPagination: false,
      })),
    };
    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);
    act(() => {
      for (let index = 0; index < liveEntryCount; index += 1) {
        result.current.upsertLiveTranscriptEntry(
          new Proxy(
            messageEntry({
              id: `live-${index}`,
              text: `Live ${index}`,
              createdAt: 2_000 + index,
            }),
            {
              get(target, property, receiver) {
                if (property === "id") {
                  liveEntryIdReads += 1;
                }
                return Reflect.get(target, property, receiver);
              },
            },
          ),
        );
      }
    });

    expect(result.current.entries.map((entry) => entry.id)).toEqual(
      Array.from({ length: liveEntryCount }, (_value, index) => `live-${index}`),
    );
    // Array upsert plus transcript/message merge read 25,650 IDs here. The
    // indexed store and ordered-append paths reduce that to 800.
    expect(liveEntryIdReads).toBeLessThanOrEqual(liveEntryCount * 12);
  });

  it("keeps streaming command output deltas with retained turn usage rows linear in replay size", async () => {
    async function measureReplayIdReads(turnUsageCount: number): Promise<number> {
      let emitEvent: ((event: AgentEvent) => void) | null = null;
      let replayIdReads = 0;
      const historyEntries: AppServerThreadEntry[] = [];
      for (let turn = 0; turn < 60; turn += 1) {
        const turnId = `turn-${turn}`;
        historyEntries.push(
          {
            type: "message",
            id: `user-${turn}`,
            role: "user",
            text: `Prompt ${turn}`,
            createdAt: 1_000 + turn * 10,
            turn: { id: turnId, status: "completed" },
          },
          {
            type: "message",
            id: `assistant-${turn}`,
            role: "assistant",
            text: `Reply ${turn}`,
            createdAt: 1_005 + turn * 10,
            turn: { id: turnId, status: "completed" },
          },
        );
      }
      const proxiedHistory = historyEntries.map((entry) =>
        new Proxy(entry, {
          get(target, property, receiver) {
            if (property === "id") {
              replayIdReads += 1;
            }
            return Reflect.get(target, property, receiver);
          },
        }),
      );
      const desktopApi: DesktopApi = {
        onAgentEvent: (listener) => {
          emitEvent = listener;
          return () => {
            emitEvent = null;
          };
        },
        readThread: vi.fn(async () => readThreadResponse({
          entries: proxiedHistory,
          hasPreviousPage: false,
          supportsPagination: false,
        })),
      };
      const { result, unmount } = renderHook(() =>
        useThreadSessionState({
          desktopApi,
          thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
        }),
      );

      await waitForThreadHydration(result);
      act(() => {
        for (let index = 0; index < turnUsageCount; index += 1) {
          result.current.upsertLiveTranscriptEntry({
            type: "activity",
            id: `live-turn-usage-turn-${index}`,
            summary: "Turn usage: 120 tokens · $0.001",
            status: "completed",
            createdAt: 1_006 + index * 10,
            turn: { id: `turn-${index}`, status: "completed" },
            details: [
              {
                id: `live-turn-usage-turn-${index}:detail`,
                kind: "read",
                label: "Turn usage",
              },
            ],
          });
        }
      });

      act(() => {
        emitEvent?.({
          backend: "codex",
          notification: {
            method: "item/started",
            params: {
              threadId: "thread-1",
              turnId: "turn-live",
              item: {
                id: "cmd-live",
                type: "commandExecution",
                command: "pnpm test",
                status: "inProgress",
              },
            },
          },
        });
      });

      replayIdReads = 0;
      for (let delta = 0; delta < 10; delta += 1) {
        act(() => {
          emitEvent?.({
            backend: "codex",
            notification: {
              method: "item/commandExecution/outputDelta",
              params: {
                threadId: "thread-1",
                turnId: "turn-live",
                itemId: "cmd-live",
                delta: `line ${delta}\n`,
              },
            },
          });
        });
      }
      unmount();
      return replayIdReads;
    }

    const withTwoUsageRows = await measureReplayIdReads(2);
    const withTwentyUsageRows = await measureReplayIdReads(20);
    // An O(N * M) merge or optimistic-pruning scan grows ~10x between M=2 and M=20.
    // Indexed pruning and deferred turn-usage anchoring keep it O(N + M).
    expect(withTwentyUsageRows).toBeLessThanOrEqual(withTwoUsageRows * 2.5);
  });

  it("keeps refresh matching linear across repeated identical prompt texts", async () => {
    async function measureRepeatedPromptReads(promptCount: number): Promise<number> {
      let textReads = 0;
      let readCount = 0;
      const olderEntry = messageEntry({
        id: "older-history",
        role: "user",
        text: "Earlier context",
        createdAt: 500,
      });
      const initialTail = Array.from({ length: promptCount }, (_value, index) =>
        new Proxy(
          {
            type: "message" as const,
            id: `old-${index}`,
            role: "user" as const,
            text: "continue",
            createdAt: 1_000 + index * 10,
            turn: { id: `turn-${index}`, status: "completed" as const },
          },
          {
            get(target, property, receiver) {
              if (property === "text") {
                textReads += 1;
              }
              return Reflect.get(target, property, receiver);
            },
          },
        ),
      );
      const refreshedTail = Array.from({ length: promptCount }, (_value, index) => ({
        type: "message" as const,
        id: `fresh-${index}`,
        role: "user" as const,
        text: "continue",
        createdAt: 1_000 + index * 10,
        turn: { id: `turn-${index}`, status: "completed" as const },
      }));

      const readThread = vi.fn(async (params: { before?: string }) => {
        readCount += 1;
        if (params.before) {
          return readThreadResponse({
            entries: [olderEntry],
            hasPreviousPage: false,
            supportsPagination: true,
          });
        }
        return readThreadResponse({
          entries: readCount === 1 ? initialTail : refreshedTail,
          hasPreviousPage: true,
          previousCursor: "cursor-older",
          supportsPagination: true,
        });
      });

      const desktopApi: DesktopApi = {
        onAgentEvent: () => () => undefined,
        readThread,
      };
      const { result, rerender, unmount } = renderHook(
        ({ updatedAt }: { updatedAt: number }) =>
          useThreadSessionState({
            desktopApi,
            initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
            thread: buildThread({ id: "thread-1", updatedAt }),
          }),
        { initialProps: { updatedAt: 1_000 } },
      );

      await waitForThreadHydration(result);
      await act(async () => {
        await result.current.loadOlder();
      });

      textReads = 0;
      rerender({ updatedAt: 2_000 });
      await waitFor(() => {
        expect(readThread).toHaveBeenCalledTimes(3);
      });
      await waitFor(() => {
        expect(result.current.response?.replay.entries.at(-1)?.id).toBe(`fresh-${promptCount - 1}`);
      });
      unmount();
      return textReads;
    }

    const smallReads = await measureRepeatedPromptReads(20);
    const largeReads = await measureRepeatedPromptReads(60);
    // An O(K^2) scan over shared logical buckets grows ~9x for 3x prompts.
    expect(largeReads).toBeLessThanOrEqual(smallReads * 4);
  });

  it("does not serialize full file diffs into JSON keys on transcript refresh", async () => {
    let readCount = 0;
    const diffMarker = "LARGE_DIFF_PAYLOAD_MARKER";
    const makeDiffEntry = (index: number): AppServerThreadActivityEntry => ({
      type: "activity",
      id: `edit-${index}`,
      summary: `Edited file-${index}.ts`,
      status: "completed",
      createdAt: 1_000 + index * 10,
      turn: { id: `turn-${index}`, status: "completed" },
      details: [
        {
          id: `detail-${index}`,
          kind: "write",
          label: `Edited file-${index}.ts`,
          path: `/repo/file-${index}.ts`,
          fileDiff: {
            kind: "update",
            additions: 10,
            removals: 2,
            diff: `diff --git a/file-${index}.ts b/file-${index}.ts\n+${diffMarker}:${"x".repeat(4_096)}\n`,
          },
        },
      ],
    });

    const initialEntries: AppServerThreadEntry[] = Array.from({ length: 12 }, (_v, i) => makeDiffEntry(i));
    const readThread = vi.fn(async () => {
      readCount += 1;
      const entries: AppServerThreadEntry[] =
        readCount === 1
          ? initialEntries
          : [
              ...Array.from({ length: 12 }, (_v, i) => makeDiffEntry(i)),
              messageEntry({
                id: "latest-msg",
                role: "assistant",
                text: "Done",
                createdAt: 2_000,
              }),
            ];
      return readThreadResponse({
        entries,
        hasPreviousPage: false,
        supportsPagination: false,
      });
    });

    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const { result, rerender } = renderHook(
      ({ updatedAt }: { updatedAt: number }) =>
        useThreadSessionState({
          desktopApi,
          thread: buildThread({ id: "thread-1", updatedAt }),
        }),
      { initialProps: { updatedAt: 1_000 } },
    );

    await waitForThreadHydration(result);
    const stringifySpy = vi.spyOn(JSON, "stringify");
    try {
      rerender({ updatedAt: 2_000 });
      await waitFor(() => {
        expect(readThread).toHaveBeenCalledTimes(2);
      });
      await waitFor(() => {
        expect(result.current.entries.at(-1)?.id).toBe("latest-msg");
      });
      const serializedDiffCalls = stringifySpy.mock.results.filter(
        (entry) => entry.type === "return" && typeof entry.value === "string" && entry.value.includes(diffMarker),
      );
      expect(serializedDiffCalls).toHaveLength(0);
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it("does not rescan split-hydrated launch messages for every live update", async () => {
    const historyMessageCount = 48;
    const liveUpdateCount = 12;
    const launchpadText = "Keep this prompt visible while the turn starts.";

    async function measureMessageTextReads(
      includeLaunchpadState: boolean,
    ): Promise<number> {
      let messageTextReads = 0;
      const messageEntries: AppServerThreadMessageEntry[] = Array.from(
        { length: historyMessageCount },
        (_value, index) => ({
          ...messageEntry({
            id: `history-${index}`,
            role: "user",
            text: `Historical prompt ${index}`,
            createdAt: index,
          }),
          turn: {
            id: `history-turn-${index}`,
            status: "completed" as const,
          },
        }),
      );
      const entries: AppServerThreadEntry[] = messageEntries;
      const hydratedLaunchMessage: AppServerThreadMessage = {
        id: "hydrated-launch",
        role: "user",
        text: launchpadText,
        createdAt: 1_000,
      };
      const messages: AppServerThreadMessage[] = [
        ...messageEntries.map(
          ({ type: _type, turn: _turn, ...message }) => message,
        ),
        hydratedLaunchMessage,
      ].map((message) => new Proxy(message, {
        get(target, property, receiver) {
          if (property === "text") {
            messageTextReads += 1;
          }
          return Reflect.get(target, property, receiver);
        },
      }));
      const desktopApi: DesktopApi = {
        onAgentEvent: () => () => undefined,
        readThread: async ({ backend, threadId }) => ({
          backend: backend ?? "codex",
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries,
            messages,
            pagination: {
              supportsPagination: true,
              hasPreviousPage: false,
            },
          },
        }),
      };
      const { result, rerender, unmount } = renderHook(
        ({ showLaunchpadState }) =>
          useThreadSessionState({
            desktopApi,
            thread: {
              ...buildThread({ id: "thread-1", updatedAt: 2_000 }),
              ...(showLaunchpadState
                ? {
                    optimisticUserMessage: {
                      text: launchpadText,
                      createdAt: 1_000,
                    },
                    optimisticActiveTurn: {
                      id: "turn-1",
                      statusText: "Thinking",
                      startedAt: 1_000,
                    },
                  }
                : {}),
            },
          }),
        { initialProps: { showLaunchpadState: includeLaunchpadState } },
      );

      await waitForThreadHydration(result);
      rerender({ showLaunchpadState: false });
      await waitFor(() => {
        expect(result.current.messages.at(-1)?.id).toBe("hydrated-launch");
      });
      messageTextReads = 0;

      for (let index = 0; index < liveUpdateCount; index += 1) {
        act(() => {
          result.current.upsertLiveTranscriptEntry({
            type: "activity",
            id: `live-activity-${index}`,
            summary: `Live activity ${index}`,
            createdAt: 2_000 + index,
            details: [],
            turn: {
              id: "turn-1",
              status: "in_progress",
              startedAt: 1_000,
            },
          });
        });
      }

      const measuredReads = messageTextReads;
      unmount();
      return measuredReads;
    }

    const baselineReads = await measureMessageTextReads(false);
    const launchpadReads = await measureMessageTextReads(true);

    // Launch-message correlation may inspect the hydrated projection once,
    // but live tail updates must not multiply that full-transcript scan.
    expect(launchpadReads - baselineReads).toBeLessThanOrEqual(
      (historyMessageCount + 1) * 2,
    );
  });

  it("coalesces reviews and suppresses duplicates across page-tail boundaries", async () => {
    const fullReview = [
      "Full review comments:",
      "- [P1] Keep exact ID ordering — src/thread.ts:42",
    ].join("\n");
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(readThreadResponse({
        entries: [
          messageEntry({
            id: "review-assistant",
            text: fullReview,
            createdAt: 500,
          }),
          messageEntry({
            id: "duplicate-assistant",
            text: "Duplicate review summary",
            createdAt: 600,
          }),
          messageEntry({ id: "repeat-a", text: "Repeated", createdAt: 700 }),
          messageEntry({ id: "repeat-b", text: "Repeated", createdAt: 800 }),
        ],
        hasPreviousPage: true,
        previousCursor: "older",
      }))
      .mockResolvedValueOnce(readThreadResponse({
        entries: [
          reviewEntry({
            id: "review-base",
            review: "Full review comments:",
            createdAt: 100,
          }),
          reviewEntry({
            id: "review-duplicate",
            review: "Duplicate review summary",
            createdAt: 200,
          }),
        ],
        hasPreviousPage: false,
      }));
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);
    await act(async () => {
      await result.current.loadOlder();
    });

    expect(result.current.entries.map((entry) => entry.id)).toEqual([
      "review-base",
      "review-duplicate",
      "repeat-a",
      "repeat-b",
    ]);
    expect(result.current.entries[0]).toMatchObject({
      type: "review",
      review: fullReview,
    });
    expect(result.current.messages.map((message) => message.id)).toEqual([
      "repeat-a",
      "repeat-b",
    ]);
    expect(result.current.messages.map((message) => message.text)).toEqual([
      "Repeated",
      "Repeated",
    ]);
  });

  it("uses a live tail review to suppress a matching retained assistant message", async () => {
    const duplicateText = "Review result delivered from the live tail";
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(readThreadResponse({
        entries: [
          messageEntry({ id: "recent-anchor", text: "Recent", createdAt: 300 }),
        ],
        hasPreviousPage: true,
        previousCursor: "older",
      }))
      .mockResolvedValueOnce(readThreadResponse({
        entries: [
          messageEntry({ id: "retained-duplicate", text: duplicateText, createdAt: 100 }),
        ],
        hasPreviousPage: false,
      }));
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);
    await act(async () => {
      await result.current.loadOlder();
    });
    expect(result.current.entries.map((entry) => entry.id)).toEqual([
      "retained-duplicate",
      "recent-anchor",
    ]);

    act(() => {
      result.current.upsertLiveTranscriptEntry(
        reviewEntry({
          id: "live-review",
          review: duplicateText,
          createdAt: 500,
        }),
      );
    });

    expect(result.current.entries.map((entry) => entry.id)).toEqual([
      "recent-anchor",
      "live-review",
    ]);
    expect(result.current.messages.map((message) => message.id)).toEqual([
      "recent-anchor",
    ]);
  });

  it("drops retained review indexes when a rewind resets loaded history", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const duplicateText = "Historical review summary";
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(readThreadResponse({
        entries: [
          messageEntry({ id: "before-rewind", text: duplicateText, createdAt: 300 }),
        ],
        hasPreviousPage: true,
        previousCursor: "older",
      }))
      .mockResolvedValueOnce(readThreadResponse({
        entries: [
          reviewEntry({ id: "historical-review", review: duplicateText, createdAt: 100 }),
        ],
        hasPreviousPage: false,
      }))
      .mockResolvedValue(readThreadResponse({
        entries: [
          messageEntry({ id: "after-rewind", text: duplicateText, createdAt: 500 }),
        ],
        // The rewound history still has an older page, so only the reset
        // keeps the discarded page off screen.
        hasPreviousPage: true,
        previousCursor: "after-rewind",
      }));
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventHandler = listener;
        return () => undefined;
      },
      readThread,
    };
    const { result, rerender } = renderHook(
      ({ updatedAt }) =>
        useThreadSessionState({
          desktopApi,
          initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
          thread: buildThread({ id: "thread-1", updatedAt }),
        }),
      { initialProps: { updatedAt: 1_000 } },
    );

    await waitForThreadHydration(result);
    await act(async () => {
      await result.current.loadOlder();
    });
    expect(result.current.entries.map((entry) => entry.id)).toEqual([
      "historical-review",
    ]);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/rewound",
          params: { threadId: "thread-1", targetPromptIndex: 0, updatedAt: 2_000 },
        },
      });
    });
    rerender({ updatedAt: 2_000 });

    await waitFor(() => {
      expect(result.current.entries.map((entry) => entry.id)).toEqual([
        "after-rewind",
      ]);
    });
  });

  it("keeps cross-page review coalescing ordered across lagging hydration", async () => {
    let resolveRefresh:
      | ((response: AppServerReadThreadResponse) => void)
      | undefined;
    const fullReview = [
      "Full review comments:",
      "- [P2] Preserve the loaded prefix — src/history.ts:9",
    ].join("\n");
    const initialTail = readThreadResponse({
      entries: [
        messageEntry({ id: "recent-anchor", text: "Recent", createdAt: 300 }),
      ],
      hasPreviousPage: true,
      previousCursor: "older",
    });
    const olderPage = readThreadResponse({
      entries: [
        messageEntry({ id: "oldest-anchor", text: "Oldest", createdAt: 50 }),
        reviewEntry({
          id: "historical-review",
          review: "Full review comments:",
          createdAt: 100,
        }),
      ],
      hasPreviousPage: false,
    });
    const refreshPromise = new Promise<AppServerReadThreadResponse>((resolve) => {
      resolveRefresh = resolve;
    });
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(initialTail)
      .mockResolvedValueOnce(olderPage)
      .mockImplementation(async () => await refreshPromise);
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const { result, rerender } = renderHook(
      ({ updatedAt }) =>
        useThreadSessionState({
          desktopApi,
          initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
          thread: buildThread({ id: "thread-1", updatedAt }),
        }),
      { initialProps: { updatedAt: 1_000 } },
    );

    await waitForThreadHydration(result);
    await act(async () => {
      await result.current.loadOlder();
    });
    rerender({ updatedAt: 2_000 });
    await waitFor(() => {
      expect(resolveRefresh).toBeDefined();
    });

    act(() => {
      result.current.upsertLiveTranscriptEntry(messageEntry({
        id: "live-review-output",
        text: fullReview,
        createdAt: 500,
      }));
    });
    expect(result.current.entries.map((entry) => entry.id)).toEqual([
      "oldest-anchor",
      "historical-review",
      "recent-anchor",
    ]);
    expect(result.current.entries[1]).toMatchObject({ review: fullReview });

    await act(async () => {
      resolveRefresh?.(readThreadResponse({
        entries: [
          messageEntry({ id: "recent-anchor", text: "Recent", createdAt: 300 }),
        ],
        hasPreviousPage: true,
        previousCursor: "older-again",
      }));
      await Promise.resolve();
    });

    expect(result.current.entries.map((entry) => entry.id)).toEqual([
      "oldest-anchor",
      "historical-review",
      "recent-anchor",
    ]);
    expect(result.current.entries[1]).toMatchObject({ review: fullReview });
  });

  it("replaces an overlapping live tail when hydrated message ids change", async () => {
    let now = 10_000;
    vi.spyOn(Date, "now").mockImplementation(() => now++);
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const activeTurn = {
      id: "turn-current",
      status: "in_progress" as const,
      startedAt: 1_000,
    };
    const completedTurn = {
      ...activeTurn,
      status: "completed" as const,
      completedAt: 2_000,
    };
    const initialTail = readThreadResponse({
      entries: [
        {
          ...messageEntry({
            id: "stable-tail-anchor",
            role: "user",
            text: "Earlier prompt",
            createdAt: 500,
          }),
          turn: { id: "turn-earlier", status: "completed" },
        },
        {
          ...messageEntry({
            id: "current-user",
            role: "user",
            text: "Audit the backports",
            createdAt: 1_000,
          }),
          turn: activeTurn,
        },
      ],
      hasPreviousPage: true,
      previousCursor: "stable-tail-anchor",
      threadStatus: "active",
    });
    const olderPage = readThreadResponse({
      entries: [
        messageEntry({
          id: "older-message",
          role: "user",
          text: "Older history",
          createdAt: 100,
        }),
      ],
      hasPreviousPage: false,
    });
    const refreshedTail = readThreadResponse({
      entries: [
        {
          ...messageEntry({
            id: "stable-tail-anchor",
            role: "user",
            text: "Earlier prompt",
            createdAt: 500,
          }),
          turn: { id: "turn-earlier", status: "completed" },
        },
        {
          ...messageEntry({
            id: "current-user",
            role: "user",
            text: "Audit the backports",
            createdAt: 1_000,
          }),
          turn: completedTurn,
        },
        {
          ...messageEntry({
            id: "item-57",
            text: "First commentary.",
            createdAt: 1_100,
          }),
          phase: "commentary" as const,
          turn: completedTurn,
        },
        {
          ...messageEntry({
            id: "item-58",
            text: "Second commentary.",
            createdAt: 1_300,
          }),
          phase: "commentary" as const,
          turn: completedTurn,
        },
        {
          ...messageEntry({
            id: "item-61",
            text: "Final answer.",
            createdAt: 2_000,
          }),
          phase: "final" as const,
          turn: completedTurn,
        },
      ],
      hasPreviousPage: true,
      previousCursor: "stable-tail-anchor",
    });
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(initialTail)
      .mockResolvedValueOnce(olderPage)
      .mockResolvedValueOnce(refreshedTail);
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread,
    };
    const { result, rerender } = renderHook(
      ({ updatedAt }: { updatedAt: number }) =>
        useThreadSessionState({
          desktopApi,
          initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
          thread: buildThread({ id: "thread-1", updatedAt }),
        }),
      { initialProps: { updatedAt: 1_000 } },
    );

    await waitForThreadHydration(result);
    await act(async () => {
      await result.current.loadOlder();
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-1",
            turn: activeTurn,
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/agentMessage/delta",
          params: {
            threadId: "thread-1",
            turnId: activeTurn.id,
            itemId: "live-commentary-1",
            delta: "First commentary.",
            phase: "commentary",
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: activeTurn.id,
            item: {
              id: "read-1",
              type: "commandExecution",
              command: "rg -n backport src",
              commandActions: [{ type: "search", path: "src" }],
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/agentMessage/delta",
          params: {
            threadId: "thread-1",
            turnId: activeTurn.id,
            itemId: "live-commentary-2",
            delta: "Second commentary.",
            phase: "commentary",
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: activeTurn.id,
            item: {
              id: "live-commentary-2",
              type: "agentMessage",
              phase: "commentary",
              text: "Second commentary.",
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: activeTurn.id,
            item: {
              id: "live-final",
              type: "agentMessage",
              phase: "final_answer",
              text: "Final answer.",
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: activeTurn.id,
            turn: {
              ...completedTurn,
              output: [{ type: "text", text: "Final answer." }],
            },
          },
        },
      });
    });
    expect(transcriptLabels(result.current.entries)).toEqual([
      "message:Older history",
      "message:Earlier prompt",
      "message:Audit the backports",
      "message:First commentary.",
      "activity:Searched src",
      "message:Second commentary.",
      "message:Final answer.",
    ]);

    rerender({ updatedAt: 2_000 });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(3);
    });
    await waitFor(() => {
      expect(transcriptLabels(result.current.entries)).toEqual([
        "message:Older history",
        "message:Earlier prompt",
        "message:Audit the backports",
        "message:First commentary.",
        "activity:Searched src",
        "message:Second commentary.",
        "message:Final answer.",
      ]);
    });

  });

  it("preserves completed live entries omitted by a stale tail refresh", async () => {
    const turn = {
      id: "completed-live-turn",
      status: "completed" as const,
      startedAt: 200,
      completedAt: 400,
    };
    const anchor = {
      ...messageEntry({
        id: "tail-anchor",
        role: "user" as const,
        text: "Prompt",
        createdAt: 200,
      }),
      turn,
    };
    const initialTail = readThreadResponse({
      entries: [
        anchor,
        {
          ...messageEntry({
            id: "live-commentary",
            text: "Completed commentary",
            createdAt: 300,
          }),
          phase: "commentary" as const,
          turn,
        },
        {
          ...messageEntry({
            id: "live-final",
            text: "Completed final",
            createdAt: 400,
          }),
          phase: "final" as const,
          turn,
        },
      ],
      hasPreviousPage: true,
      previousCursor: "tail-anchor",
    });
    const olderPage = readThreadResponse({
      entries: [
        messageEntry({
          id: "older-message",
          role: "user",
          text: "Older history",
          createdAt: 100,
        }),
      ],
      hasPreviousPage: false,
    });
    const staleTail = readThreadResponse({
      entries: [anchor],
      hasPreviousPage: true,
      previousCursor: "tail-anchor",
    });
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(initialTail)
      .mockResolvedValueOnce(olderPage)
      .mockResolvedValueOnce(staleTail);
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const { result, rerender } = renderHook(
      ({ updatedAt }: { updatedAt: number }) =>
        useThreadSessionState({
          desktopApi,
          initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
          thread: buildThread({ id: "thread-1", updatedAt }),
        }),
      { initialProps: { updatedAt: 1_000 } },
    );

    await waitForThreadHydration(result);
    await act(async () => {
      await result.current.loadOlder();
    });

    rerender({ updatedAt: 2_000 });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(3);
    });
    await waitFor(() => {
      expect(transcriptLabels(result.current.entries)).toEqual([
        "message:Older history",
        "message:Prompt",
        "message:Completed commentary",
        "message:Completed final",
      ]);
    });
  });

  it("preserves a loaded prefix when the latest page starts mid-turn", async () => {
    const turn = {
      id: "split-turn",
      status: "completed" as const,
      startedAt: 100,
      completedAt: 400,
    };
    const initialTail = readThreadResponse({
      entries: [
        {
          ...messageEntry({
            id: "middle-live-id",
            text: "Middle of the turn",
            createdAt: 200,
          }),
          phase: "commentary" as const,
          turn,
        },
        {
          ...messageEntry({
            id: "turn-final",
            text: "Turn final",
            createdAt: 400,
          }),
          phase: "final" as const,
          turn,
        },
      ],
      hasPreviousPage: true,
      previousCursor: "middle-live-id",
    });
    const olderPage = readThreadResponse({
      entries: [
        {
          ...messageEntry({
            id: "earlier-same-turn",
            text: "Earlier in the same turn",
            createdAt: 100,
          }),
          phase: "commentary" as const,
          turn,
        },
      ],
      hasPreviousPage: true,
      previousCursor: "older-page",
    });
    const refreshedTail = readThreadResponse({
      entries: [
        {
          ...messageEntry({
            id: "middle-normalized-id",
            text: "Middle of the turn",
            createdAt: 200,
          }),
          phase: "commentary" as const,
          turn,
        },
        {
          ...messageEntry({
            id: "turn-final",
            text: "Turn final",
            createdAt: 400,
          }),
          phase: "final" as const,
          turn,
        },
      ],
      hasPreviousPage: true,
      previousCursor: "middle-normalized-id",
    });
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(initialTail)
      .mockResolvedValueOnce(olderPage)
      .mockResolvedValueOnce(refreshedTail);
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const { result, rerender } = renderHook(
      ({ updatedAt }: { updatedAt: number }) =>
        useThreadSessionState({
          desktopApi,
          initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
          thread: buildThread({ id: "thread-1", updatedAt }),
        }),
      { initialProps: { updatedAt: 1_000 } },
    );

    await waitForThreadHydration(result);
    await act(async () => {
      await result.current.loadOlder();
    });

    rerender({ updatedAt: 2_000 });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(3);
    });
    await waitFor(() => {
      expect(transcriptLabels(result.current.entries)).toEqual([
        "message:Earlier in the same turn",
        "message:Middle of the turn",
        "message:Turn final",
      ]);
    });
  });

  it("keeps the latest page authoritative across dirty older-page overlap", async () => {
    const initialTail = readThreadResponse({
      entries: [
        messageEntry({
          id: "tail-first",
          role: "user",
          text: "Tail first",
          createdAt: 200,
        }),
        messageEntry({
          id: "tail-last",
          text: "Tail last",
          createdAt: 300,
        }),
      ],
      hasPreviousPage: true,
      previousCursor: "tail-first",
    });
    const dirtyOlderPage = readThreadResponse({
      entries: [
        messageEntry({
          id: "older-entry",
          role: "user",
          text: "Older entry",
          createdAt: 100,
        }),
        messageEntry({
          id: "tail-last",
          text: "Stale tail last",
          createdAt: 300,
        }),
      ],
      hasPreviousPage: false,
    });
    const laggingRefreshedTail = readThreadResponse({
      entries: [
        messageEntry({
          id: "tail-later",
          text: "Tail later",
          createdAt: 400,
        }),
      ],
      hasPreviousPage: true,
      previousCursor: "tail-later",
    });
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(initialTail)
      .mockResolvedValueOnce(dirtyOlderPage)
      .mockResolvedValueOnce(laggingRefreshedTail);
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const { result, rerender } = renderHook(
      ({ updatedAt }: { updatedAt: number }) =>
        useThreadSessionState({
          desktopApi,
          initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
          thread: buildThread({ id: "thread-1", updatedAt }),
        }),
      { initialProps: { updatedAt: 1_000 } }
    );

    await waitForThreadHydration(result);
    await act(async () => {
      await result.current.loadOlder();
    });

    expect(transcriptLabels(result.current.entries)).toEqual([
      "message:Older entry",
      "message:Tail first",
      "message:Tail last",
    ]);

    rerender({ updatedAt: 2_000 });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(3);
    });
    await waitFor(() => {
      expect(transcriptLabels(result.current.entries)).toEqual([
        "message:Older entry",
        "message:Tail first",
        "message:Tail last",
        "message:Tail later",
      ]);
    });
  });

  it("preserves repeated transcript content with distinct entry ids", async () => {
    const initialTail = readThreadResponse({
      entries: [
        messageEntry({
          id: "repeat-newer",
          text: "Still working.",
          createdAt: 300,
        }),
      ],
      hasPreviousPage: true,
      previousCursor: "repeat-newer",
    });
    const olderPage = readThreadResponse({
      entries: [
        messageEntry({
          id: "repeat-older",
          text: "Still working.",
          createdAt: 200,
        }),
      ],
      hasPreviousPage: false,
    });
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(initialTail)
      .mockResolvedValueOnce(olderPage);
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);
    await act(async () => {
      await result.current.loadOlder();
    });

    expect(result.current.entries.map((entry) => entry.id)).toEqual([
      "repeat-older",
      "repeat-newer",
    ]);
  });

  it("does not prepend a post-compaction live turn ahead of refreshed history", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const completedTurn = {
      id: "turn-after-compaction",
      status: "completed" as const,
      startedAt: 500,
      completedAt: 700,
    };
    const initialTail = readThreadResponse({
      entries: [
        messageEntry({
          id: "recent-before-compaction",
          role: "user",
          text: "Recent history",
          createdAt: 300,
        }),
      ],
      hasPreviousPage: true,
      previousCursor: "recent-before-compaction",
    });
    const olderPage = readThreadResponse({
      entries: [
        messageEntry({
          id: "older-before-compaction",
          role: "user",
          text: "Older history",
          createdAt: 100,
        }),
      ],
      hasPreviousPage: false,
    });
    const refreshedTail = readThreadResponse({
      entries: [
        messageEntry({
          id: "recent-before-compaction",
          role: "user",
          text: "Recent history",
          createdAt: 300,
        }),
        {
          ...messageEntry({
            id: "auto-fix-user",
            role: "user",
            text: "Auto-fix started",
            createdAt: 500,
          }),
          turn: completedTurn,
        },
        {
          ...messageEntry({
            id: "auto-fix-final",
            text: "Auto-fix finished",
            createdAt: 700,
          }),
          phase: "final" as const,
          turn: completedTurn,
        },
      ],
      hasPreviousPage: true,
      previousCursor: "recent-before-compaction",
    });
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(initialTail)
      .mockResolvedValueOnce(olderPage)
      .mockResolvedValue(refreshedTail);
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread,
    };
    const { result, rerender, unmount } = renderHook(
      ({ updatedAt }: { updatedAt: number }) =>
        useThreadSessionState({
          desktopApi,
          initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
          thread: buildThread({ id: "thread-1", updatedAt }),
        }),
      { initialProps: { updatedAt: 1_000 } },
    );

    await waitForThreadHydration(result);
    await act(async () => {
      await result.current.loadOlder();
    });
    expect(transcriptLabels(result.current.entries)).toEqual([
      "message:Older history",
      "message:Recent history",
    ]);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/compacted",
          params: { threadId: "thread-1" },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: completedTurn.id,
            item: {
              id: "auto-fix-user",
              type: "userMessage",
              text: "Auto-fix started",
            },
          },
        },
      });
    });

    // Compaction keeps the loaded history, so the live turn follows it.
    expect(transcriptLabels(result.current.entries)).toEqual([
      "message:Older history",
      "message:Recent history",
      "message:Auto-fix started",
    ]);

    rerender({ updatedAt: 2_000 });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(3);
    });
    await waitFor(() => {
      expect(transcriptLabels(result.current.entries)).toEqual([
        "message:Older history",
        "message:Recent history",
        "message:Auto-fix started",
        "message:Auto-fix finished",
      ]);
    });
    unmount();
  });

  it("invalidates loaded transcript history after a rewind notification", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(readThreadResponse({
        entries: [messageEntry({
          id: "discarded-message",
          role: "assistant",
          text: "Discarded branch",
          createdAt: 1_000,
        })],
        hasPreviousPage: false,
      }))
      .mockResolvedValue(readThreadResponse({
        entries: [messageEntry({
          id: "retained-message",
          role: "assistant",
          text: "Retained branch",
          createdAt: 900,
        })],
        hasPreviousPage: false,
      }));
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread,
    };
    const { result, rerender } = renderHook(
      ({ updatedAt }: { updatedAt: number }) =>
        useThreadSessionState({
          desktopApi,
          thread: buildThread({ id: "thread-1", updatedAt }),
        }),
      { initialProps: { updatedAt: 1_000 } },
    );
    await waitForThreadHydration(result);
    expect(transcriptLabels(result.current.entries)).toEqual([
      "message:Discarded branch",
    ]);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/rewound",
          params: {
            threadId: "thread-1",
            targetPromptIndex: 0,
            updatedAt: 2_000,
          },
        },
      });
    });
    expect(result.current.entries).toEqual([]);

    rerender({ updatedAt: 2_000 });
    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(transcriptLabels(result.current.entries)).toEqual([
        "message:Retained branch",
      ]);
    });
  });

  it("releases older-history loading when a fresher hydration supersedes it", async () => {
    const initialTail = readThreadResponse({
      entries: [
        messageEntry({ id: "recent-1", text: "Recent 1", createdAt: 300 }),
      ],
      hasPreviousPage: true,
      previousCursor: "older-page",
    });
    const refreshedTail = readThreadResponse({
      entries: [
        messageEntry({ id: "recent-2", text: "Recent 2", createdAt: 400 }),
      ],
      hasPreviousPage: true,
      previousCursor: "older-page-after-refresh",
    });
    let resolveOlderPage:
      | ((response: AppServerReadThreadResponse) => void)
      | undefined;
    const olderPagePending = new Promise<AppServerReadThreadResponse>((resolve) => {
      resolveOlderPage = resolve;
    });
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(initialTail)
      .mockReturnValueOnce(olderPagePending)
      .mockResolvedValueOnce(refreshedTail);
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const { result, rerender } = renderHook(
      ({ updatedAt }: { updatedAt: number }) =>
        useThreadSessionState({
          desktopApi,
          initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
          thread: buildThread({ id: "thread-1", updatedAt }),
        }),
      {
        initialProps: { updatedAt: 1_000 },
      }
    );

    await waitForThreadHydration(result);
    act(() => {
      void result.current.loadOlder();
    });
    await waitFor(() => {
      expect(result.current.loadingMore).toBe(true);
      expect(readThread).toHaveBeenCalledTimes(2);
    });

    rerender({ updatedAt: 2_000 });
    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(3);
      expect(result.current.response?.replay.pagination.previousCursor).toBe(
        "older-page-after-refresh",
      );
    });

    act(() => {
      resolveOlderPage?.(readThreadResponse({
        entries: [
          messageEntry({ id: "older-1", text: "Older 1", createdAt: 100 }),
        ],
        hasPreviousPage: false,
      }));
    });
    await waitFor(() => {
      expect(result.current.loadingMore).toBe(false);
    });
    expect(transcriptLabels(result.current.entries)).toEqual([
      "message:Recent 2",
    ]);
  });

  it("retains transcript reading state across temporary view unmounts", async () => {
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread: vi.fn(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        threadStatus: "idle" as const,
        replay: {
          entries: [
            messageEntry({
              createdAt: 100,
              id: `${threadId}-message`,
              text: `History for ${threadId}`,
            }),
          ],
          messages: [],
          pagination: {
            supportsPagination: true,
            hasPreviousPage: false,
          },
        },
      })),
    };
    const { result, rerender } = renderHook(
      ({ threadId }: { threadId: string }) =>
        useThreadSessionState({
          desktopApi,
          thread: buildThread({ id: threadId, updatedAt: 1_000 }),
        }),
      { initialProps: { threadId: "thread-1" } }
    );

    await waitForThreadHydration(result);
    act(() => {
      result.current.setExpandedTranscriptActivityIds(["turn-usage-1"]);
      result.current.setExpandedTranscriptWorkPhaseGroupIds(["work-group-1"]);
      result.current.setRenderedTranscriptEntryLimit(90);
      result.current.setViewport({
        row: { key: "prompt", within: 24 },
        distanceFromBottom: 480,
        isGluedToBottom: false,
        scrollTop: 720,
      });
    });

    rerender({ threadId: "thread-2" });
    await waitForThreadHydration(result, "thread-2");
    rerender({ threadId: "thread-1" });

    await waitFor(() => {
      expect(result.current.response?.threadId).toBe("thread-1");
      expect(result.current.expandedTranscriptActivityIds).toEqual([
        "turn-usage-1",
      ]);
      expect(result.current.expandedTranscriptWorkPhaseGroupIds).toEqual([
        "work-group-1",
      ]);
      expect(result.current.renderedTranscriptEntryLimit).toBe(90);
      expect(result.current.viewport).toEqual({
        row: { key: "prompt", within: 24 },
        distanceFromBottom: 480,
        isGluedToBottom: false,
        scrollTop: 720,
      });
    });
  });

  it("rehydrates the selected thread when the initial history limit changes", async () => {
    const readThread = vi.fn(async ({ backend, threadId }) => ({
      backend: backend ?? "codex",
      fetchedAt: Date.now(),
      threadId,
      threadStatus: "idle" as const,
      replay: {
        entries: [],
        messages: [],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
    }));
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const thread = buildThread({ id: "thread-1", updatedAt: 1_000 });
    const { result, rerender } = renderHook(
      ({ initialHistoryLimit }: { initialHistoryLimit?: number }) =>
        useThreadSessionState({
          desktopApi,
          initialHistoryLimit,
          thread,
        }),
      {
        initialProps: {
          initialHistoryLimit: undefined as number | undefined,
        },
      }
    );

    await waitForThreadHydration(result);
    expect(readThread).toHaveBeenCalledTimes(1);
    expect(readThread).toHaveBeenLastCalledWith({
      display: { resource: "transcript", deferReasoningBodies: true },
      backend: "codex",
      threadId: "thread-1",
    });

    rerender({ initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
    expect(readThread).toHaveBeenLastCalledWith({
      display: { resource: "transcript", deferReasoningBodies: true, deferCommandOutput: true },
      backend: "codex",
      limit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
      threadId: "thread-1",
    });
  });

  it("rehydrates setup activity when environment runtime arrives without a timestamp change", async () => {
    const setupActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "codex-environment-setup-environment",
      summary: "Environment setup completed: Fixture Env",
      status: "completed",
      details: [],
    };
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(readThreadResponse({
        entries: [],
        hasPreviousPage: false,
      }))
      .mockResolvedValueOnce(readThreadResponse({
        entries: [setupActivity],
        hasPreviousPage: false,
      }));
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const initialThread = buildThread({ id: "thread-1", updatedAt: 1_000 });
    const hydratedEnvironmentThread = buildThread({
      id: "thread-1",
      updatedAt: 1_000,
      codexEnvironmentRuntime: {
        environmentId: "environment",
        environmentName: "Fixture Env",
        executionTarget: "local",
        cwd: "/repo/worktree",
        setupStatus: "completed",
        setupCommand: "printf setup-output && sleep 2",
        setupOutput: "setup-output",
        setupExitCode: 0,
        setupDurationMs: 2_000,
      },
    });

    const { result, rerender } = renderHook(
      ({ currentThread }) =>
        useThreadSessionState({
          desktopApi,
          thread: currentThread,
        }),
      {
        initialProps: {
          currentThread: initialThread,
        },
      },
    );

    await waitForThreadHydration(result);
    expect(readThread).toHaveBeenCalledTimes(1);

    rerender({ currentThread: hydratedEnvironmentThread });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(result.current.entries).toContainEqual(setupActivity);
    });
  });

  it("keeps a newer active turn busy when an older turn completion arrives", async () => {
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread: vi.fn(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        threadStatus: "active" as const,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(agentEventHandler).toBeDefined();
    });

    act(() => {
      result.current.setActiveTurnId("turn-2");
      result.current.setPendingStatusText("Thinking");
    });
    expect(result.current.threadBusy).toBe(true);

    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              id: "turn-1",
              status: "completed",
              output: [{ type: "text", text: "First turn finished late." }],
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(
        result.current.entries.map((entry) =>
          entry.type === "message" ? `${entry.role}:${entry.text}` : entry.type
        )
      ).toContain("assistant:First turn finished late.");
    });
    expect(result.current.activeTurnId).toBe("turn-2");
    expect(result.current.threadBusy).toBe(true);
    expect(result.current.pendingStatusText).toBe("Thinking");
  });

  it("adopts the in-progress turn from a mid-turn hydration snapshot", async () => {
    // A viewer that opens a thread mid-turn (a fresh window, or a federation
    // remote viewer) never saw turn/started. The hydrated snapshot is the only
    // signal, and without adoption the transcript collapses live commentary.
    const liveTurn = {
      id: "turn-live",
      status: "in_progress" as const,
      startedAt: 5_000,
    };
    const response = readThreadResponse({
      entries: [
        {
          type: "message",
          id: "c1",
          role: "assistant",
          phase: "commentary",
          text: "Working on it.",
          turn: liveTurn,
        },
        {
          type: "activity",
          id: "tool-1",
          summary: "Used 2 tools",
          details: [],
          turn: liveTurn,
        },
      ],
      hasPreviousPage: false,
      threadStatus: "active",
    });
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread: vi.fn(async () => response),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);
    expect(result.current.activeTurnId).toBe("turn-live");
    expect(result.current.activeTurnStartedAt).toBe(5_000);
  });

  it.each([
    { transition: "active", interaction: false, expectedTurn: "turn-1" },
    { transition: "active", interaction: true, expectedTurn: "turn-1" },
    { transition: "idle", interaction: true, expectedTurn: undefined },
    { transition: "completed then active", interaction: true, expectedTurn: undefined },
    { transition: "completed twice then active", interaction: true, expectedTurn: undefined },
    { transition: "new turn then active", interaction: true, expectedTurn: "turn-2" },
  ])("hydrates compatible mid-turn state after $transition (interaction: $interaction)", async ({
    transition, interaction, expectedTurn,
  }) => {
    let emit: (event: AgentEvent) => void = () => undefined;
    let resolveRead!: (response: AppServerReadThreadResponse) => void;
    const readThread = vi.fn(() => new Promise<AppServerReadThreadResponse>((resolve) => {
      resolveRead = resolve;
    }));
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => { emit = listener; return () => undefined; },
      readThread,
    };
    const response: AppServerReadThreadResponse = {
      ...readThreadResponse({
        entries: [{
          ...messageEntry({ id: "commentary-1", createdAt: 5_000, text: "Working." }),
          phase: "commentary",
          turn: { id: "turn-1", status: "in_progress", startedAt: 5_000 },
        }],
        hasPreviousPage: false,
        threadStatus: "active",
      }),
      ...(interaction ? {
        pendingRequest: {
          method: "item/tool/requestUserInput" as const,
          params: {
            threadId: "thread-1", turnId: "turn-1", itemId: "input-1", requestId: "request-1",
            questions: [{
              id: "scope", header: "Scope", question: "Which scope?", isOther: false, isSecret: false,
              options: [{ label: "Current", description: "Use the current scope." }],
            }],
          },
        },
      } : {}),
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi,
      thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
    }));
    await waitFor(() => expect(readThread).toHaveBeenCalledTimes(1));

    act(() => {
      if (transition === "completed then active" || transition === "completed twice then active") {
        emit({ backend: "codex", notification: { method: "turn/completed", params: {
          threadId: "thread-1", turnId: "turn-1",
          turn: { id: "turn-1", status: "completed", output: [{ type: "text", text: "Done." }] },
        } } });
        if (transition === "completed twice then active") {
          emit({ backend: "codex", notification: { method: "turn/completed", params: {
            threadId: "thread-1", turnId: "turn-1",
            turn: { id: "turn-1", status: "completed", output: [{ type: "text", text: "Done." }] },
          } } });
        }
      } else if (transition === "new turn then active") {
        emit({ backend: "codex", notification: { method: "turn/started", params: {
          threadId: "thread-1", turn: { id: "turn-2", status: "inProgress" },
        } } });
      }
      emit({ backend: "codex", notification: { method: "thread/status/changed", params: {
        threadId: "thread-1", status: { type: transition === "idle" ? "idle" : "active" },
      } } });
    });
    await act(async () => { resolveRead(response); });
    await waitForThreadHydration(result);

    expect(result.current.activeTurnId).toBe(expectedTurn);
    expect(result.current.threadBusy).toBe(transition !== "idle");
    expect(result.current.response?.replay.entries.some((entry) => entry.id === "commentary-1")).toBe(true);
    if (transition === "active" && interaction) {
      expect(result.current.pendingUserInput?.requestId).toBe("request-1");
      expect(result.current.pendingStatusText).toBe("Waiting for input");
    } else {
      expect(result.current.pendingUserInput).toBeUndefined();
    }
    if (transition === "active" && !interaction) {
      expect(result.current.activeTurnStartedAt).toBe(5_000);
    }
  });

  it("does not adopt a stale in-progress turn from an idle hydration snapshot", async () => {
    const staleTurn = {
      id: "turn-stale",
      status: "in_progress" as const,
      startedAt: 5_000,
    };
    const response = readThreadResponse({
      entries: [
        {
          type: "message",
          id: "c1",
          role: "assistant",
          phase: "commentary",
          text: "Interrupted mid-flight.",
          turn: staleTurn,
        },
      ],
      hasPreviousPage: false,
      threadStatus: "idle",
    });
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread: vi.fn(async () => response),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);
    expect(result.current.activeTurnId).toBeUndefined();
    expect(result.current.activeTurnStartedAt).toBeUndefined();
  });

  it("keeps the optimistic user message ahead of the completed assistant reply", async () => {
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [
            {
              type: "message" as const,
              id: `${threadId}-message-1`,
              role: "assistant" as const,
              text: `Loaded ${threadId}`,
            },
          ],
          messages: [
            {
              id: `${threadId}-message-1`,
              role: "assistant" as const,
              text: `Loaded ${threadId}`,
            },
          ],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })
    );

    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(result.current.entries).toHaveLength(1);
    });

    act(() => {
      result.current.addOptimisticUserMessage("Please fix transcript ordering.");
    });

    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              output: [{ type: "text", text: "Transcript ordering is fixed." }],
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(
        result.current.entries.map((entry) =>
          entry.type === "message" ? `${entry.role}:${entry.text}` : entry.type
        )
      ).toEqual([
        "assistant:Loaded thread-1",
        "user:Please fix transcript ordering.",
        "assistant:Transcript ordering is fixed.",
      ]);
    });

    expect(
      result.current.response?.replay.messages.map(
        (message) => `${message.role}:${message.text}`
      )
    ).toEqual([
      "assistant:Loaded thread-1",
      "user:Please fix transcript ordering.",
      "assistant:Transcript ordering is fixed.",
    ]);
  });

  it("materializes a started user message before assistant output", async () => {
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread: async () => readThreadResponse({
        entries: [],
        hasPreviousPage: false,
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );
    await waitForThreadHydration(result);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-2",
            turn: {
              id: "turn-2",
              status: "in_progress",
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-2",
            item: {
              id: "user-message-2",
              type: "userMessage",
              content: [{ type: "text", text: "Run the corrected command." }],
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-2",
            item: {
              id: "user-message-2",
              type: "userMessage",
              content: [{ type: "text", text: "Run the corrected command." }],
            },
          },
        },
      });
    });

    act(() => {
      result.current.addOptimisticUserMessage(
        "Run the corrected command.",
        [],
        "turn-2",
      );
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-2",
            item: {
              id: "assistant-message-2",
              type: "agentMessage",
              text: "The corrected command is running.",
            },
          },
        },
      });
    });

    expect(
      result.current.entries.map((entry) =>
        entry.type === "message" ? `${entry.role}:${entry.text}` : entry.type
      )
    ).toEqual([
      "user:Run the corrected command.",
      "assistant:The corrected command is running.",
    ]);
  });

  it("preserves PR automation provenance on a live user message", async () => {
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread: async () => readThreadResponse({
        entries: [],
        hasPreviousPage: false,
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );
    await waitForThreadHydration(result);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-2",
            item: {
              id: "user-message-2",
              type: "userMessage",
              content: [{ type: "text", text: "Repair the failing PR." }],
              origin: {
                kind: "pwragent",
                prAutomation: {
                  kind: "auto-fix",
                  prKey: "pwrdrvr/PwrAgent#1948",
                  prNumber: 1948,
                  prTitle: "Fix disappearing launch message",
                  failedCheckUrl: "https://github.com/pwrdrvr/PwrAgent/actions/runs/1",
                  headSha: "c6f1ab8df5304858c8b83cefbe1c7e8822a9571b",
                  eventKinds: ["ci-failure", "merge-conflict"],
                },
              },
            },
          },
        },
      });
    });

    expect(result.current.entries).toHaveLength(1);
    expect(result.current.entries[0]).toMatchObject({
      type: "message",
      role: "user",
      origin: {
        kind: "pwragent",
        prAutomation: {
          kind: "auto-fix",
          prKey: "pwrdrvr/PwrAgent#1948",
          prNumber: 1948,
          prTitle: "Fix disappearing launch message",
          failedCheckUrl: "https://github.com/pwrdrvr/PwrAgent/actions/runs/1",
          headSha: "c6f1ab8df5304858c8b83cefbe1c7e8822a9571b",
          eventKinds: ["ci-failure", "merge-conflict"],
        },
      },
    });
  });

  it("keeps the dependency id on a continuation message origin", async () => {
    let agentEventHandler:
      | ((event: { backend: "codex"; notification: { method: string; params: Record<string, unknown> } }) => void)
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread: async () => readThreadResponse({ entries: [], hasPreviousPage: false }),
    };
    const { result } = renderHook(() =>
      useThreadSessionState({ desktopApi, thread: buildThread({ id: "thread-1", updatedAt: 1_000 }) })
    );
    await waitForThreadHydration(result);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "continuation",
              type: "userMessage",
              text: "PwrAgent resumed this thread because its prerequisites were met (all of 1).",
              origin: { kind: "pwragent", dependencyId: "dependency-1" },
            },
          },
        },
      });
    });

    expect(result.current.entries).toContainEqual(expect.objectContaining({
      type: "message", id: "continuation", origin: { kind: "pwragent", dependencyId: "dependency-1" },
    }));
  });

  it("does not duplicate a final reported by both item and turn completion", async () => {
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread: async () => readThreadResponse({
        entries: [],
        hasPreviousPage: false,
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );
    await waitForThreadHydration(result);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "assistant-final-1",
              type: "agentMessage",
              phase: "final_answer",
              text: "Sent.",
              origin: { kind: "pwragent", systemReason: "thread-correspondence" },
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              id: "turn-1",
              status: "completed",
              output: [{ type: "text", text: "Sent." }],
            },
          },
        },
      });
    });

    expect(
      result.current.entries.filter(
        (entry) =>
          entry.type === "message"
          && entry.role === "assistant"
          && entry.text === "Sent."
      )
    ).toHaveLength(1);
    expect(result.current.entries[0]).toMatchObject({
      origin: { kind: "pwragent", systemReason: "thread-correspondence" },
    });
  });

  it("replaces a promoted optimistic user message when the completed user item arrives later", async () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => {
      now += 10;
      return now;
    });
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      result.current.addOptimisticUserMessage("Please fix transcript ordering.");
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "assistant-message-1",
              type: "agentMessage",
              text: "Working on it.",
            },
          },
        },
      });
    });

    expect(result.current.response?.replay.messages).toEqual([
      expect.objectContaining({
        id: expect.stringMatching(/^optimistic-/),
        role: "user",
        text: "Please fix transcript ordering.",
      }),
      expect.objectContaining({
        id: "assistant-message-1",
        role: "assistant",
        text: "Working on it.",
      }),
    ]);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "user-message-1",
              type: "userMessage",
              origin: {
                kind: "agent",
                sourceThread: {
                  backend: "codex",
                  messageId: "correspondence:source-message",
                  instanceId: "pwr_source",
                  instanceLabel: "Source Mac",
                  celestialIcon: "moon",
                  threadId: "parent-thread",
                  title: "Parent thread",
                },
              },
              content: [
                {
                  type: "text",
                  text: "Please fix transcript ordering.",
                },
              ],
            },
          },
        },
      });
    });

    expect(
      result.current.entries.map((entry) =>
        entry.type === "message" ? `${entry.id}:${entry.role}:${entry.text}` : entry.type
      )
    ).toEqual([
      "user-message-1:user:Please fix transcript ordering.",
      "assistant-message-1:assistant:Working on it.",
    ]);
    expect(
      result.current.response?.replay.messages.filter(
        (message) =>
          message.role === "user" &&
          message.text === "Please fix transcript ordering."
      )
    ).toEqual([
      expect.objectContaining({
        id: "user-message-1",
        origin: {
          kind: "agent",
          sourceThread: {
            backend: "codex",
            messageId: "correspondence:source-message",
            instanceId: "pwr_source",
            instanceLabel: "Source Mac",
            celestialIcon: "moon",
            threadId: "parent-thread",
            title: "Parent thread",
          },
        },
      }),
    ]);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-2",
            item: {
              id: "user-message-2",
              type: "userMessage",
              origin: {
                kind: "messaging",
                messaging: {
                  platform: "slack",
                  sourceUrl:
                    "https://pwrdrvr.slack.com/archives/C012ABCDEF0/p1712023030000000",
                  surface: {
                    id: "message-thread-1",
                    kind: "thread",
                    title: "api-search circuit breaker timeout",
                    parentTitle: "signals-chat",
                    ancestorTitle: "PwrAgent",
                  },
                  actor: {
                    platformUserId: "U012345",
                    displayName: "Hunter",
                    username: "fixtureuser",
                  },
                },
              },
              content: [
                {
                  type: "text",
                  text: "Go for it.",
                },
              ],
            },
          },
        },
      });
    });

    expect(
      result.current.response?.replay.messages.find(
        (message) => message.id === "user-message-2",
      ),
    ).toEqual(
      expect.objectContaining({
        origin: {
          kind: "messaging",
          messaging: {
            platform: "slack",
            sourceUrl:
              "https://pwrdrvr.slack.com/archives/C012ABCDEF0/p1712023030000000",
            surface: {
              id: "message-thread-1",
              kind: "thread",
              title: "api-search circuit breaker timeout",
              parentTitle: "signals-chat",
              ancestorTitle: "PwrAgent",
            },
            actor: {
              platformUserId: "U012345",
              displayName: "Hunter",
              username: "fixtureuser",
            },
          },
        },
      }),
    );
  });

  it("preserves live agent provenance when an earlier hydration finishes later", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    let resolveReadThread:
      | ((response: AppServerReadThreadResponse) => void)
      | undefined;
    const readThread = vi.fn(
      async () =>
        await new Promise<AppServerReadThreadResponse>((resolve) => {
          resolveReadThread = resolve;
        })
    );
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(1);
      expect(agentEventHandler).toBeDefined();
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "injected-message",
              type: "userMessage",
              origin: {
                kind: "agent",
                sourceThread: {
                  backend: "codex",
                  threadId: "source-thread",
                  title: "Source thread",
                },
              },
              content: [{ type: "text", text: "Please continue the audit." }],
            },
          },
        },
      });
    });

    await act(async () => {
      resolveReadThread?.(
        readThreadResponse({
          entries: [
            {
              type: "message",
              id: "injected-message",
              role: "user",
              text: "Please continue the audit.",
            },
          ],
          hasPreviousPage: false,
        })
      );
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(result.current.response?.threadStatus).toBe("idle");
    });
    expect(
      result.current.response?.replay.entries.find(
        (entry) => entry.id === "injected-message",
      ),
    ).toEqual(
      expect.objectContaining({
        origin: {
          kind: "agent",
          sourceThread: {
            backend: "codex",
            threadId: "source-thread",
            title: "Source thread",
          },
        },
      }),
    );
    expect(
      result.current.response?.replay.messages.find(
        (message) => message.id === "injected-message",
      ),
    ).toEqual(
      expect.objectContaining({
        origin: {
          kind: "agent",
          sourceThread: {
            backend: "codex",
            threadId: "source-thread",
            title: "Source thread",
          },
        },
      }),
    );
  });

  it("keeps a live to-do marker through a stale read and drops a malformed one", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    let resolveReadThread:
      | ((response: AppServerReadThreadResponse) => void)
      | undefined;
    const readThread = vi.fn(
      async () =>
        await new Promise<AppServerReadThreadResponse>((resolve) => {
          resolveReadThread = resolve;
        })
    );
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(1);
      expect(agentEventHandler).toBeDefined();
    });

    const sourceThread = {
      backend: "codex" as const,
      threadId: "source-thread",
      title: "Source thread",
    };
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "todo-message",
              type: "userMessage",
              origin: {
                kind: "agent",
                sourceThread,
                threadTodo: { id: "todo-1", title: "Fix flaky sync test" },
              },
              content: [{ type: "text", text: "Stabilize the sync test." }],
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "forged-message",
              type: "userMessage",
              origin: { kind: "agent", sourceThread, threadTodo: { id: 7 } as never },
              content: [{ type: "text", text: "Ship it anyway." }],
            },
          },
        },
      });
    });

    await act(async () => {
      resolveReadThread?.(
        readThreadResponse({
          entries: [
            { type: "message", id: "todo-message", role: "user", text: "Stabilize the sync test." },
            { type: "message", id: "forged-message", role: "user", text: "Ship it anyway." },
          ],
          hasPreviousPage: false,
        })
      );
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(result.current.response?.threadStatus).toBe("idle");
    });
    const originOf = (id: string) => result.current.response?.replay.messages
      .find((message) => message.id === id)?.origin;
    expect(originOf("todo-message")).toEqual({
      kind: "agent",
      sourceThread,
      threadTodo: { id: "todo-1", title: "Fix flaky sync test" },
    });
    expect(originOf("forged-message")).toEqual({ kind: "agent", sourceThread });
  });

  it("keeps a live sub-agent message attributed to its source thread", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-monitor",
            item: {
              id: "monitor-result",
              type: "userMessage",
              origin: {
                kind: "sub-agent",
                sourceThread: {
                  backend: "codex",
                  threadId: "monitor-thread",
                  title: "Watch CI",
                },
                subAgent: {
                  kind: "monitor",
                  monitorId: "monitor-1",
                  task: "Watch CI",
                  outcome: "success",
                  summary: "All required checks passed.",
                },
              },
              content: [{ type: "text", text: "All required checks passed." }],
            },
          },
        },
      });
    });

    expect(
      result.current.response?.replay.messages.find(
        (message) => message.id === "monitor-result",
      ),
    ).toEqual(
      expect.objectContaining({
        origin: {
          kind: "sub-agent",
          sourceThread: {
            backend: "codex",
            threadId: "monitor-thread",
            title: "Watch CI",
          },
          subAgent: {
            kind: "monitor",
            monitorId: "monitor-1",
            task: "Watch CI",
            outcome: "success",
            summary: "All required checks passed.",
          },
        },
      }),
    );
  });

  it("replaces a launchpad placeholder when its user-message item completes", async () => {
    const launchpadText =
      "https://github.com/pwrdrvr/PwrSnap/pull/407 - Update the TanStack Virtual lockfile.";
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };
    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: {
          ...buildThread({ id: "thread-1", updatedAt: 2_000 }),
          optimisticUserMessage: {
            text: launchpadText,
            createdAt: 1_000,
          },
          optimisticActiveTurn: {
            id: "turn-1",
            statusText: "Thinking",
            startedAt: 2_000,
          },
        },
      })
    );

    await waitForThreadHydration(result);
    await waitFor(() => {
      expect(result.current.entries).toEqual([
        expect.objectContaining({
          id: "optimistic-launchpad-codex:thread-1",
          role: "user",
          text: launchpadText,
        }),
      ]);
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "item-1",
              type: "userMessage",
              text: launchpadText,
            },
          },
        },
      });
    });

    expect(result.current.entries).toEqual([
      expect.objectContaining({
        id: "item-1",
        role: "user",
        text: launchpadText,
        turn: expect.objectContaining({ id: "turn-1" }),
      }),
    ]);
  });

  it("keeps the launchpad prompt visible while messages hydrate ahead of entries", async () => {
    const launchpadText = "Keep this prompt visible while the turn starts.";
    const desktopApi: DesktopApi = {
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [
            {
              type: "message" as const,
              id: "assistant-commentary",
              role: "assistant" as const,
              phase: "commentary" as const,
              text: "I am starting the investigation.",
              createdAt: 2_000,
            },
          ],
          messages: [
            {
              id: "hydrated-user",
              role: "user" as const,
              text: launchpadText,
              createdAt: 1_000,
            },
            {
              id: "assistant-commentary",
              role: "assistant" as const,
              phase: "commentary" as const,
              text: "I am starting the investigation.",
              createdAt: 2_000,
            },
          ],
          pagination: {
            supportsPagination: true,
            hasPreviousPage: false,
          },
        },
      }),
    };
    const { result, rerender } = renderHook(
      ({ includeLaunchpadState }) =>
        useThreadSessionState({
          desktopApi,
          thread: {
            ...buildThread({ id: "thread-1", updatedAt: 2_000 }),
            ...(includeLaunchpadState
              ? {
                  optimisticUserMessage: {
                    text: launchpadText,
                    createdAt: 1_000,
                  },
                  optimisticActiveTurn: {
                    id: "turn-1",
                    statusText: "Thinking",
                    startedAt: 1_000,
                  },
                }
              : {}),
          },
        }),
      { initialProps: { includeLaunchpadState: true } },
    );

    await waitForThreadHydration(result);
    rerender({ includeLaunchpadState: false });
    await waitFor(() => {
      expect(
        result.current.entries.map((entry) =>
          entry.type === "message" ? `${entry.role}:${entry.text}` : entry.type
        )
      ).toEqual([
        `user:${launchpadText}`,
        "assistant:I am starting the investigation.",
      ]);
    });
    expect(
      result.current.messages.filter((message) => message.role === "user")
    ).toHaveLength(1);
  });

  it("keeps identical user messages from different turns in the message projection", async () => {
    const launchpadText = "Run the same verification again.";
    const desktopApi: DesktopApi = {
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [
            {
              type: "message" as const,
              id: "previous-user",
              role: "user" as const,
              text: launchpadText,
              createdAt: 500,
              turn: {
                id: "turn-previous",
                status: "completed" as const,
              },
            },
            {
              type: "message" as const,
              id: "assistant-commentary",
              role: "assistant" as const,
              phase: "commentary" as const,
              text: "I am starting the new verification.",
              createdAt: 2_000,
              turn: {
                id: "turn-1",
                status: "in_progress" as const,
                startedAt: 1_000,
              },
            },
          ],
          messages: [
            {
              id: "previous-user",
              role: "user" as const,
              text: launchpadText,
              createdAt: 500,
            },
            {
              id: "assistant-commentary",
              role: "assistant" as const,
              phase: "commentary" as const,
              text: "I am starting the new verification.",
              createdAt: 2_000,
            },
          ],
          pagination: {
            supportsPagination: true,
            hasPreviousPage: false,
          },
        },
      }),
    };
    const { result, rerender } = renderHook(
      ({ includeLaunchpadState }) =>
        useThreadSessionState({
          desktopApi,
          thread: {
            ...buildThread({ id: "thread-1", updatedAt: 2_000 }),
            ...(includeLaunchpadState
              ? {
                  optimisticUserMessage: {
                    text: launchpadText,
                    createdAt: 1_000,
                  },
                  optimisticActiveTurn: {
                    id: "turn-1",
                    statusText: "Thinking",
                    startedAt: 1_000,
                  },
                }
              : {}),
          },
        }),
      { initialProps: { includeLaunchpadState: true } },
    );

    await waitForThreadHydration(result);
    rerender({ includeLaunchpadState: false });
    await waitFor(() => {
      expect(
        result.current.entries
          .filter((entry) => entry.type === "message" && entry.role === "user")
          .map((entry) => entry.id)
      ).toEqual([
        "previous-user",
        "optimistic-launchpad-codex:thread-1",
      ]);
    });
    expect(
      result.current.messages
        .filter((message) => message.role === "user")
        .map((message) => message.id)
    ).toEqual([
      "previous-user",
      "optimistic-launchpad-codex:thread-1",
    ]);
  });

  it("keeps a duplicate optimistic user message when the launch item completes", async () => {
    const messageText = "Please update the TanStack Virtual lockfile.";
    let authoritativeEntries: AppServerThreadEntry[] = [];
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: async () => readThreadResponse({
        entries: authoritativeEntries,
        hasPreviousPage: false,
        supportsPagination: false,
      }),
    };
    const { result, rerender } = renderHook(
      ({ updatedAt }) =>
        useThreadSessionState({
          desktopApi,
          thread: {
            ...buildThread({ id: "thread-1", updatedAt }),
            optimisticUserMessage: {
              text: messageText,
              createdAt: 1_000,
            },
            optimisticActiveTurn: {
              id: "turn-1",
              statusText: "Thinking",
              startedAt: 2_000,
            },
          },
        }),
      { initialProps: { updatedAt: 2_000 } },
    );

    await waitForThreadHydration(result);
    let duplicateOptimisticId = "";
    act(() => {
      duplicateOptimisticId = result.current.addOptimisticUserMessage(messageText);
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "item-1",
              type: "userMessage",
              text: messageText,
            },
          },
        },
      });
    });

    const userEntries = result.current.entries.filter(
      (entry): entry is AppServerThreadMessageEntry =>
        entry.type === "message" && entry.role === "user"
    );
    expect(userEntries).toHaveLength(2);
    expect(userEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "item-1",
          text: messageText,
          turn: expect.objectContaining({ id: "turn-1" }),
        }),
        expect.objectContaining({
          id: duplicateOptimisticId,
          text: messageText,
        }),
      ])
    );

    authoritativeEntries = [
      userEntries.find((entry) => entry.id === "item-1")!,
    ];
    rerender({ updatedAt: 3_000 });

    await waitFor(() => {
      const hydratedUserEntryIds = result.current.entries
        .filter((entry) => entry.type === "message" && entry.role === "user")
        .map((entry) => entry.id);
      expect(hydratedUserEntryIds).toHaveLength(2);
      expect(hydratedUserEntryIds).toEqual(
        expect.arrayContaining(["item-1", duplicateOptimisticId])
      );
    });
  });

  it("does not reconcile a launchpad placeholder with another turn's identical user message", async () => {
    const messageText = "Please update the TanStack Virtual lockfile.";
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };
    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: {
          ...buildThread({ id: "thread-1", updatedAt: 2_000 }),
          optimisticUserMessage: {
            text: messageText,
            createdAt: 1_000,
          },
          optimisticActiveTurn: {
            id: "turn-1",
            statusText: "Thinking",
            startedAt: 1_000,
          },
        },
      })
    );

    await waitForThreadHydration(result);
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-2",
            item: {
              id: "item-turn-2",
              type: "userMessage",
              text: messageText,
            },
          },
        },
      });
    });

    const userEntryIds = result.current.entries
      .filter((entry) => entry.type === "message" && entry.role === "user")
      .map((entry) => entry.id);
    expect(userEntryIds).toHaveLength(2);
    expect(userEntryIds).toEqual(
      expect.arrayContaining([
        "optimistic-launchpad-codex:thread-1",
        "item-turn-2",
      ])
    );
  });

  it("keeps an optimistic image user message ahead of a hydrated assistant final", async () => {
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => {
        return {
          backend: backend ?? "codex",
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries: [
              {
                type: "message" as const,
                id: "assistant-final",
                role: "assistant" as const,
                phase: "final" as const,
                text: "It is a screenshot of PwrAgent.",
                createdAt: 2_000,
              },
            ],
            messages: [
              {
                id: "assistant-final",
                role: "assistant" as const,
                text: "It is a screenshot of PwrAgent.",
                createdAt: 2_000,
              },
            ],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          },
        };
      }
    );
    const desktopApi: DesktopApi = { readThread };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: {
          ...buildThread({ id: "thread-1", updatedAt: 2_000 }),
          optimisticUserMessage: {
            text: "What's in this image?",
            createdAt: 1_000,
            imageParts: [{ type: "image", url: "data:image/png;base64,AQID" }],
          },
        },
      })
    );

    await waitForThreadHydration(result);
    await waitFor(() => {
      expect(
        result.current.entries.map((entry) =>
          entry.type === "message" ? `${entry.role}:${entry.text}` : entry.type
        )
      ).toEqual([
        "user:What's in this image?",
        "assistant:It is a screenshot of PwrAgent.",
      ]);
    });
    expect(
      result.current.messages.map((message) => `${message.role}:${message.text}`)
    ).toEqual([
      "user:What's in this image?",
      "assistant:It is a screenshot of PwrAgent.",
    ]);
  });

  it("deduplicates hydrated image prompt wrappers against selected optimistic input", async () => {
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => {
        return {
          backend: backend ?? "codex",
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries: [
              {
                type: "message" as const,
                id: "hydrated-user",
                role: "user" as const,
                text: "What's in this image?\n\n<image name=[Image #1]>\n\n</image>",
                parts: [
                  { type: "text" as const, text: "What's in this image?" },
                  { type: "text" as const, text: "<image name=[Image #1]>" },
                  { type: "image" as const, url: "file:///tmp/materialized.png" },
                  { type: "text" as const, text: "</image>" },
                ],
                createdAt: 2_000,
              },
              {
                type: "message" as const,
                id: "assistant-final",
                role: "assistant" as const,
                phase: "final" as const,
                text: "It is a screenshot of PwrAgent.",
                createdAt: 3_000,
              },
            ],
            messages: [
              {
                id: "hydrated-user",
                role: "user" as const,
                text: "What's in this image?\n\n<image name=[Image #1]>\n\n</image>",
                parts: [
                  { type: "text" as const, text: "What's in this image?" },
                  { type: "text" as const, text: "<image name=[Image #1]>" },
                  { type: "image" as const, url: "file:///tmp/materialized.png" },
                  { type: "text" as const, text: "</image>" },
                ],
                createdAt: 2_000,
              },
              {
                id: "assistant-final",
                role: "assistant" as const,
                text: "It is a screenshot of PwrAgent.",
                createdAt: 3_000,
              },
            ],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          },
        };
      }
    );
    const desktopApi: DesktopApi = { readThread };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: {
          ...buildThread({ id: "thread-1", updatedAt: 3_000 }),
          optimisticUserMessage: {
            text: "What's in this image?",
            createdAt: 1_000,
            imageParts: [{ type: "image", url: "data:image/png;base64,AQID" }],
          },
        },
      })
    );

    await waitForThreadHydration(result);
    await waitFor(() => {
      expect(
        result.current.entries.map((entry) =>
          entry.type === "message" ? `${entry.role}:${entry.text}` : entry.type
        )
      ).toEqual([
        "user:What's in this image?",
        "assistant:It is a screenshot of PwrAgent.",
      ]);
    });
    const [userEntry] = result.current.entries;
    expect(userEntry).toMatchObject({
      type: "message",
      role: "user",
      text: "What's in this image?",
      parts: [
        { type: "text", text: "What's in this image?" },
        { type: "image", url: "file:///tmp/materialized.png" },
      ],
    });
  });

  it("preserves selected optimistic image input when hydrated prompt is text-only", async () => {
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => {
        return {
          backend: backend ?? "codex",
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries: [
              {
                type: "message" as const,
                id: "hydrated-user",
                role: "user" as const,
                text: "what's in this?",
                createdAt: 2_000,
              },
              {
                type: "message" as const,
                id: "assistant-final",
                role: "assistant" as const,
                phase: "final" as const,
                text: "It is a screenshot of PwrAgent.",
                createdAt: 3_000,
              },
            ],
            messages: [
              {
                id: "hydrated-user",
                role: "user" as const,
                text: "what's in this?",
                createdAt: 2_000,
              },
              {
                id: "assistant-final",
                role: "assistant" as const,
                text: "It is a screenshot of PwrAgent.",
                createdAt: 3_000,
              },
            ],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          },
        };
      }
    );
    const desktopApi: DesktopApi = { readThread };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: {
          ...buildThread({ id: "thread-1", updatedAt: 3_000 }),
          optimisticUserMessage: {
            text: "what's in this?",
            createdAt: 1_000,
            imageParts: [{ type: "image", url: "data:image/png;base64,AQID" }],
          },
        },
      })
    );

    await waitForThreadHydration(result);
    await waitFor(() => {
      expect(
        result.current.entries.map((entry) =>
          entry.type === "message" ? `${entry.role}:${entry.text}` : entry.type
        )
      ).toEqual([
        "user:what's in this?",
        "assistant:It is a screenshot of PwrAgent.",
      ]);
    });
    const [userEntry] = result.current.entries;
    expect(userEntry).toMatchObject({
      type: "message",
      role: "user",
      text: "what's in this?",
      parts: [
        { type: "text", text: "what's in this?" },
        { type: "image", url: "data:image/png;base64,AQID" },
      ],
    });
  });

  it("does not copy attachments between historical messages with identical captions", async () => {
    const earlier = { type: "message" as const, id: "earlier", role: "user" as const, text: "same caption", createdAt: 1000,
      parts: [{ type: "image" as const, url: "file:///old-a.png" }, { type: "image" as const, url: "file:///old-b.png" }] };
    const later = { ...earlier, id: "later", createdAt: 2000, parts: [{ type: "image" as const, url: "file:///new.png" }] };
    let entries = [earlier];
    const desktopApi: DesktopApi = { readThread: vi.fn(async () => ({ backend: "codex" as const, threadId: "thread-1", fetchedAt: Date.now(),
      replay: { entries, messages: entries, pagination: { supportsPagination: false, hasPreviousPage: false } } })) };
    const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread: buildThread({ id: "thread-1", updatedAt: 3000 }) }));
    await waitForThreadHydration(result);
    entries = [earlier, later];
    await act(async () => { await result.current.reload(); });
    expect(result.current.entries.find((entry) => entry.id === "later")).toMatchObject({ parts: later.parts });
  });

  it("does not guess which repeated-caption message belongs to an optimistic image send", async () => {
    const messages = ["first", "second"].map((id) => ({ type: "message" as const, id, role: "user" as const,
      text: "same caption", createdAt: 2000, parts: [{ type: "image" as const, url: `file:///${id}.png` }] }));
    const desktopApi: DesktopApi = { readThread: vi.fn(async () => ({ backend: "codex" as const, threadId: "thread-1", fetchedAt: Date.now(),
      replay: { entries: messages, messages, pagination: { supportsPagination: false, hasPreviousPage: false } } })) };
    const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread: { ...buildThread({ id: "thread-1", updatedAt: 3000 }),
      optimisticUserMessage: { text: "same caption", createdAt: 1000,
        imageParts: [{ type: "image", url: "file:///send-a.png" }, { type: "image", url: "file:///send-b.png" }] } } }));
    await waitForThreadHydration(result);
    for (const message of messages) expect(result.current.entries.find((entry) => entry.id === message.id)).toMatchObject({ parts: message.parts });
  });

  it("preserves both GIF and PNG while an active-turn refresh echoes only the GIF", async () => {
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => {
        return {
          backend: backend ?? "codex",
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries: [
              {
                type: "message" as const,
                id: "hydrated-user",
                role: "user" as const,
                text: "what's in this?",
                parts: [{ type: "image" as const, url: "file:///tmp/echo.gif" }],
                createdAt: 2_000,
              },
              {
                type: "message" as const,
                id: "assistant-final",
                role: "assistant" as const,
                phase: "commentary" as const,
                text: "It is a screenshot of PwrAgent.",
                createdAt: 3_000,
              },
            ],
            messages: [
              {
                id: "hydrated-user",
                role: "user" as const,
                text: "what's in this?",
                parts: [{ type: "image" as const, url: "file:///tmp/echo.gif" }],
                createdAt: 2_000,
              },
              {
                id: "assistant-final",
                role: "assistant" as const,
                text: "It is a screenshot of PwrAgent.",
                createdAt: 3_000,
              },
            ],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          },
        };
      }
    );
    const desktopApi: DesktopApi = { readThread };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: {
          ...buildThread({ id: "thread-1", updatedAt: 3_000 }),
          threadStatus: "active",
          optimisticUserMessage: {
            text: "what's in this?",
            createdAt: 1_000,
            imageParts: [{ type: "image", url: "data:image/gif;base64,R0lG" }, { type: "image", url: "data:image/png;base64,AQID" }],
          },
        },
      })
    );

    await waitForThreadHydration(result);
    await waitFor(() => {
      expect(
        result.current.entries.map((entry) =>
          entry.type === "message" ? `${entry.role}:${entry.text}` : entry.type
        )
      ).toEqual([
        "user:what's in this?",
        "assistant:It is a screenshot of PwrAgent.",
      ]);
    });
    const [userEntry] = result.current.entries;
    expect(userEntry).toMatchObject({
      type: "message",
      role: "user",
      text: "what's in this?",
      parts: [
        { type: "text", text: "what's in this?" },
        { type: "image", url: "data:image/gif;base64,R0lG" },
        { type: "image", url: "data:image/png;base64,AQID" },
      ],
    });
  });

  it("materializes completed steer user messages in the transcript", async () => {
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [
            {
              type: "message" as const,
              id: `${threadId}-message-1`,
              role: "assistant" as const,
              text: `Loaded ${threadId}`,
            },
          ],
          messages: [
            {
              id: `${threadId}-message-1`,
              role: "assistant" as const,
              text: `Loaded ${threadId}`,
            },
          ],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })
    );

    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(result.current.entries).toHaveLength(1);
    });

    act(() => {
      result.current.addOptimisticUserMessage("Steer while thinking.");
    });

    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              type: "userMessage",
              id: "steer-message-1",
              content: [
                {
                  type: "text",
                  text: "Steer while thinking.",
                },
              ],
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(
        result.current.entries.map((entry) =>
          entry.type === "message" ? `${entry.role}:${entry.text}` : entry.type
        )
      ).toEqual([
        "assistant:Loaded thread-1",
        "user:Steer while thinking.",
      ]);
    });

    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              output: [{ type: "text", text: "Steer acknowledged." }],
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(
        result.current.entries.map((entry) =>
          entry.type === "message" ? `${entry.role}:${entry.text}` : entry.type
        )
      ).toEqual([
        "assistant:Loaded thread-1",
        "user:Steer while thinking.",
        "assistant:Steer acknowledged.",
      ]);
    });
  });

  it("preserves optimistic image attachments when Codex echoes a text-only user message", async () => {
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })
    );

    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      result.current.addOptimisticUserMessage("What's in this image?", [
        { type: "image", url: "data:image/png;base64,AQID" },
      ]);
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              type: "userMessage",
              id: "user-message-1",
              content: [
                {
                  type: "text",
                  text: "What's in this image?",
                },
              ],
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(
        result.current.entries.map((entry) =>
          entry.type === "message" ? `${entry.role}:${entry.text}` : entry.type
        )
      ).toEqual(["user:What's in this image?"]);
    });
    const [entry] = result.current.entries;
    expect(entry).toMatchObject({
      type: "message",
      role: "user",
      text: "What's in this image?",
      parts: [
        { type: "text", text: "What's in this image?" },
        { type: "image", url: "data:image/png;base64,AQID" },
      ],
    });
  });

  it("reconciles redacted PDF file references and hidden PDF context to the Composer entry", async () => {
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };
    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    const composerText = "Compare [@Jeep](~/Downloads/Jeep).";
    act(() => {
      result.current.addOptimisticUserMessage(composerText);
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              type: "userMessage",
              id: "user-message-1",
              content: [
                {
                  type: "text",
                  text: [
                    "Compare @Jeep.",
                    "<pwragent-pdf-context>",
                    "PwrAgent owns this local PDF.",
                    "</pwragent-pdf-context>",
                  ].join("\n\n"),
                },
              ],
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(result.current.entries).toEqual([
        expect.objectContaining({
          id: "user-message-1",
          role: "user",
          text: composerText,
          parts: [{ type: "text", text: composerText }],
        }),
      ]);
    });
  });

  it("keeps live protocol activity before hydrated review output after completion", async () => {
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const readThread = vi
      .fn()
      .mockImplementationOnce(
        async ({
          backend,
          threadId,
        }: {
          backend?: AppServerBackendKind;
          threadId: string;
        }) => ({
          backend: backend ?? "codex",
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries: [
              {
                type: "message" as const,
                id: `${threadId}-message-1`,
                role: "user" as const,
                text: "Review the branch.",
              },
            ],
            messages: [
              {
                id: `${threadId}-message-1`,
                role: "user" as const,
                text: "Review the branch.",
              },
            ],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          },
        })
      )
      .mockImplementationOnce(
        async ({
          backend,
          threadId,
        }: {
          backend?: AppServerBackendKind;
          threadId: string;
        }) => ({
          backend: backend ?? "codex",
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries: [
              {
                type: "message" as const,
                id: `${threadId}-message-1`,
                role: "user" as const,
                text: "Review the branch.",
              },
              {
                type: "review" as const,
                id: "review-result",
                review: "Review finding.",
                turn: {
                  id: "review-turn",
                  status: "completed" as const,
                  durationMs: 211_000,
                },
              },
            ],
            messages: [
              {
                id: `${threadId}-message-1`,
                role: "user" as const,
                text: "Review the branch.",
              },
            ],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          },
        })
      );

    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(result.current.entries).toHaveLength(1);
    });

    const liveActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "live-tools-review-turn",
      createdAt: 1_100,
      summary: "Used 2 tools",
      status: "in_progress",
      details: [
        {
          id: "cmd-1",
          kind: "read",
          label: "Read SKILL.md",
          status: "completed",
        },
      ],
      turn: {
        id: "review-turn",
        status: "in_progress",
        startedAt: 1_050,
      },
    };

    act(() => {
      result.current.upsertLiveTranscriptEntry(liveActivity);
    });

    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "review-turn",
            turn: {
              id: "review-turn",
              status: "completed",
              output: [],
              durationMs: 211_000,
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(result.current.entries.map((entry) => entry.id)).toEqual([
        "thread-1-message-1",
        "live-tools-review-turn",
        "review-result",
      ]);
    });
    expect(result.current.entries[1]).toMatchObject({
      type: "activity",
      summary: "Used 2 tools",
      turn: {
        id: "review-turn",
        status: "completed",
        durationMs: 211_000,
      },
    });
  });

  it("keeps a deferred auto-review row through its turn's completion read and drops it once the next turn is in the replay", async () => {
    // Codex's thread/read has no record of auto reviews, so the row lives only
    // in memory: kept after its turn, discarded after the next one.
    let agentEventHandler:
      | ((event: {
          backend: "codex";
          notification: { method: string; params: Record<string, unknown> };
        }) => void)
      | undefined;
    const turnOf = (id: string) => ({ id, status: "completed" as const, durationMs: 60_000 });
    const turnEntries = (index: number): AppServerThreadEntry[] => [
      { type: "message", id: `u${index}`, role: "user", text: `Request ${index}.`, turn: turnOf(`turn-${index}`) },
      {
        type: "activity",
        id: `t${index}`,
        createdAt: index * 10_000 + 2_000,
        summary: "Used 1 tool",
        status: "completed",
        details: [{ id: `t${index}-cmd`, kind: "command", label: "pnpm test", status: "completed" }],
        turn: turnOf(`turn-${index}`),
      },
      {
        type: "message",
        id: `a${index}`,
        role: "assistant",
        text: "Done.",
        phase: "final",
        createdAt: index * 10_000 + 3_000,
        turn: turnOf(`turn-${index}`),
      },
    ];
    const read = (entries: AppServerThreadEntry[]) => ({
      backend: "codex" as const,
      fetchedAt: Date.now(),
      threadId: "thread-1",
      replay: {
        entries,
        messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    });
    const readThread = vi.fn()
      .mockResolvedValueOnce(read(turnEntries(1).slice(0, 1)))
      .mockResolvedValueOnce(read(turnEntries(1)))
      .mockResolvedValue(read([...turnEntries(1), ...turnEntries(2)]));
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread,
    };
    const { result } = renderHook(() =>
      useThreadSessionState({ desktopApi, thread: buildThread({ id: "thread-1", updatedAt: 1_000 }) })
    );
    await waitFor(() => {
      expect(result.current.entries).toHaveLength(1);
    });

    const reviewRow: AppServerThreadActivityEntry = {
      type: "activity",
      id: "live-auto-review-warnings@turn-1",
      createdAt: 12_500,
      summary: "Auto reviews: 1 approved",
      details: [{ id: "live-auto-review-1", kind: "command", label: "Approved: Runs the tests." }],
      turn: turnOf("turn-1"),
    };
    act(() => {
      result.current.upsertLiveTranscriptEntry(reviewRow);
    });
    const completeTurn = async (turnId: string, reads: number) => {
      await act(async () => {
        agentEventHandler?.({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: { threadId: "thread-1", turnId, turn: turnOf(turnId) },
          },
        });
      });
      await waitFor(() => {
        expect(readThread).toHaveBeenCalledTimes(reads);
      });
    };

    await completeTurn("turn-1", 2);
    await waitFor(() => {
      expect(result.current.entries.map((entry) => entry.id)).toEqual([
        "u1",
        "t1",
        "live-auto-review-warnings@turn-1",
        "a1",
      ]);
    });

    await completeTurn("turn-2", 3);
    await waitFor(() => {
      expect(result.current.entries.map((entry) => entry.id)).toEqual(["u1", "t1", "a1", "u2", "t2", "a2"]);
    });
  });

  it("materializes a new thread in user-then-assistant order on completion", async () => {
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })
    );

    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-empty", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(result.current.response?.replay.entries).toEqual([]);
    });

    act(() => {
      result.current.addOptimisticUserMessage("Start a new ordered thread.");
    });

    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-empty",
            turnId: "turn-2",
            turn: {
              output: [{ type: "text", text: "The new thread is ordered." }],
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(
        result.current.entries.map((entry) =>
          entry.type === "message" ? `${entry.role}:${entry.text}` : entry.type
        )
      ).toEqual([
        "user:Start a new ordered thread.",
        "assistant:The new thread is ordered.",
      ]);
    });
  });

  it("preserves multiple streamed assistant messages before the final answer", async () => {
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })
    );

    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(result.current.response?.replay.entries).toEqual([]);
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/agentMessage/delta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "message-1",
            delta: "First commentary.",
            phase: "commentary",
          },
        },
      });
    });

    expect(result.current.pendingAssistantMessage?.text).toBe("First commentary.");
    expect(result.current.pendingAssistantMessage?.phase).toBe("commentary");

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/agentMessage/delta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "message-2",
            delta: "Second commentary.",
            phase: "commentary",
          },
        },
      });
    });

    expect(
      result.current.entries.map((entry) =>
        entry.type === "message" ? `${entry.role}:${entry.text}` : entry.type
      )
    ).toEqual(["assistant:First commentary."]);
    expect(result.current.pendingAssistantMessage?.text).toBe("Second commentary.");
    expect(result.current.pendingAssistantMessage?.phase).toBe("commentary");

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              id: "turn-1",
              status: "completed",
              durationMs: 524_447,
              output: [{ type: "text", text: "Final answer." }],
            },
          },
        },
      });
    });

    expect(
      result.current.entries.map((entry) =>
        entry.type === "message" ? `${entry.role}:${entry.text}` : entry.type
      )
    ).toEqual([
      "assistant:First commentary.",
      "assistant:Second commentary.",
      "assistant:Final answer.",
    ]);
    expect(
      result.current.entries
        .filter((entry) => entry.type === "message")
        .map((entry) => entry.phase)
    ).toEqual(["commentary", "commentary", "final"]);
    expect(
      result.current.entries
        .filter((entry) => entry.type === "message")
        .map((entry) => entry.turn)
    ).toEqual([
      { id: "turn-1", status: "completed", durationMs: 524_447 },
      { id: "turn-1", status: "completed", durationMs: 524_447 },
      { id: "turn-1", status: "completed", durationMs: 524_447 },
    ]);
    expect(result.current.pendingAssistantMessage).toBeUndefined();
  });

  // Claude reports every assistant message of the turn as its own output
  // part. ACP agents can report the whole turn's text as one part.
  it.each([
    { shape: "one part per message", output: (texts: string[]) => texts },
    { shape: "the messages joined", output: (texts: string[]) => [texts.join("\n\n")] },
    { shape: "the messages run together", output: (texts: string[]) => [texts.join("")] },
  ])("does not repeat completed messages as a final answer when the turn output is $shape", async ({ output }) => {
    let agentEventHandler: ((event: AgentEvent) => void) | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: vi.fn(async () => readThreadResponse({
        entries: [],
        hasPreviousPage: false,
      })),
    };
    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );
    await waitFor(() => {
      expect(result.current.response?.replay.entries).toEqual([]);
    });

    const texts = [
      "Putting the duration beside the headline.",
      "Now re-rendering the screenshot.",
      "The duration now sits beside the headline.",
    ];
    act(() => {
      texts.forEach((text, index) => {
        const itemId = `message-${index + 1}`;
        agentEventHandler?.({
          backend: "codex",
          notification: {
            method: "item/agentMessage/delta",
            params: { threadId: "thread-1", turnId: "turn-1", itemId, delta: text },
          },
        });
        agentEventHandler?.({
          backend: "codex",
          notification: {
            method: "item/completed",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              item: { id: itemId, type: "agentMessage", text },
            },
          },
        });
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              id: "turn-1",
              status: "completed",
              output: output(texts).map((text) => ({ type: "text", text })),
            },
          },
        },
      });
    });

    expect(
      result.current.entries.map((entry) =>
        entry.type === "message" ? `${entry.role}:${entry.text}` : entry.type
      )
    ).toEqual(texts.map((text) => `assistant:${text}`));
  });

  // ACP streams replies as deltas only, so the turn's last reply is still
  // pending when the turn completes, and a thought is a commentary message
  // that the turn's output text leaves out.
  it("does not repeat streamed ACP replies as a final answer", async () => {
    let agentEventHandler: ((event: AgentEvent) => void) | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: vi.fn(async () => readThreadResponse({
        entries: [],
        hasPreviousPage: false,
      })),
    };
    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );
    await waitFor(() => {
      expect(result.current.response?.replay.entries).toEqual([]);
    });

    const messages = [
      { itemId: "thought-1", phase: "commentary", text: "Checking the layout." },
      { itemId: "reply-1", phase: "final", text: "Putting the duration beside the headline." },
      { itemId: "reply-2", phase: "final", text: "The duration now sits beside the headline." },
    ] as const;
    act(() => {
      for (const { itemId, phase, text } of messages) {
        agentEventHandler?.({
          backend: "codex",
          notification: {
            method: "item/agentMessage/delta",
            params: { threadId: "thread-1", turnId: "turn-1", itemId, delta: text, phase },
          },
        });
      }
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              id: "turn-1",
              status: "completed",
              output: [{
                type: "text",
                text: `${messages[1]!.text}\n\n${messages[2]!.text}`,
              }],
            },
          },
        },
      });
    });

    expect(
      result.current.entries.map((entry) =>
        entry.type === "message" ? `${entry.role}:${entry.text}` : entry.type
      )
    ).toEqual(messages.map(({ text }) => `assistant:${text}`));
  });

  it("replaces a transient message without persisting it in the transcript", async () => {
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })
    );
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread,
    };
    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );
    await flushReactUpdates();

    await waitFor(() => {
      expect(result.current.response?.replay.entries).toEqual([]);
    });

    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              id: "turn-1",
              status: "in_progress",
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/transientMessage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "transient-thought:turn-1",
            role: "assistant",
            text: "So the key logic is:",
            phase: "commentary",
          },
        },
      });
    });

    expect(result.current.pendingStatusText).toBeUndefined();
    expect(result.current.transientMessage).toMatchObject({
      id: "transient-thought:turn-1",
      role: "assistant",
      text: "So the key logic is:",
      type: "transientMessage",
    });
    expect(result.current.transientMessages).toHaveLength(1);
    expect(result.current.pendingAssistantMessage).toBeUndefined();
    expect(result.current.messages).toEqual([]);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/transientMessage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "transient-thought:turn-1",
            role: "assistant",
            text: "Tracing the image support flags.",
            phase: "commentary",
          },
        },
      });
    });

    expect(result.current.transientMessage?.text).toBe(
      "Tracing the image support flags."
    );
    expect(result.current.transientMessages.map((message) => message.text)).toEqual([
      "Tracing the image support flags.",
    ]);
    expect(result.current.messages).toEqual([]);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/transientMessage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "transient-thought:turn-1",
            role: "assistant",
            text: "",
          },
        },
      });
    });

    expect(result.current.transientMessage).toBeUndefined();
    expect(result.current.transientMessages).toEqual([]);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/transientMessage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "transient-thought:turn-1",
            role: "assistant",
            text: "Inspecting the relevant file.",
          },
        },
      });
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "read-1",
              type: "commandExecution",
              command: "sed -n '1,40p' src/one.ts",
              commandActions: [{ type: "read", path: "src/one.ts" }],
            },
          },
        },
      });
    });

    expect(result.current.pendingStatusText).toBe("Thinking");
    expect(result.current.transientMessage).toBeUndefined();
    expect(result.current.transientMessages.map((message) => message.text)).toEqual([
      "Inspecting the relevant file.",
    ]);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/transientMessage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "transient-thought:turn-1",
            role: "assistant",
            text: "Found the relevant branch.",
            phase: "commentary",
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/agentMessage/delta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "message-1",
            delta: "The image flag is disabled.",
            phase: "final",
          },
        },
      });
    });

    expect(result.current.pendingStatusText).toBe("Thinking");
    expect(result.current.pendingAssistantMessage?.text).toBe(
      "The image flag is disabled."
    );
    expect(result.current.transientMessage).toBeUndefined();
    expect(result.current.transientMessages.map((message) => message.text)).toEqual([
      "Inspecting the relevant file.",
      "Found the relevant branch.",
    ]);
    expect(
      result.current.messages.some((message) =>
        message.text.includes("Found the relevant branch.")
      )
    ).toBe(false);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              id: "turn-1",
              status: "completed",
              output: [{ type: "text", text: "The image flag is disabled." }],
            },
          },
        },
      });
    });

    expect(result.current.pendingStatusText).toBeUndefined();
    expect(result.current.transientMessage).toBeUndefined();
    expect(result.current.transientMessages.map((message) => message.text)).toEqual([
      "Inspecting the relevant file.",
      "Found the relevant branch.",
    ]);
    expect(
      result.current.messages.map((message) => message.text)
    ).toEqual(["The image flag is disabled."]);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/compacted",
          params: {
            threadId: "thread-1",
          },
        },
      });
    });

    // Compaction keeps the transcript, and the settled messages with it.
    expect(result.current.transientMessages.map((message) => message.text)).toEqual([
      "Inspecting the relevant file.",
      "Found the relevant branch.",
    ]);

    act(() => {
      for (let index = 1; index <= 51; index += 1) {
        agentEventHandler?.({
          backend: "codex",
          notification: {
            method: "item/transientMessage/updated",
            params: {
              threadId: "thread-1",
              turnId: "turn-cap",
              itemId: "transient-thought:turn-cap",
              role: "assistant",
              text: `Ephemeral segment ${index}.`,
              phase: "commentary",
            },
          },
        });
        agentEventHandler?.({
          backend: "codex",
          notification: {
            method: "item/started",
            params: {
              threadId: "thread-1",
              turnId: "turn-cap",
              item: {
                id: `read-${index}`,
                type: "commandExecution",
                command: `sed -n '${index}p' src/file.ts`,
                commandActions: [{ type: "read", path: "src/file.ts" }],
              },
            },
          },
        });
      }
    });

    expect(result.current.transientMessages).toHaveLength(50);
    expect(result.current.transientMessages[0]?.text).toBe(
      "Ephemeral segment 2.",
    );
    expect(result.current.transientMessages[49]?.text).toBe(
      "Ephemeral segment 51.",
    );
    // Compaction keeps the transcript; no transient segment joins it.
    expect(
      result.current.messages.map((message) => message.text)
    ).toEqual(["The image flag is disabled."]);
    await flushReactUpdates();
  });

  it("isolates transient messages by cached thread and turn", async () => {
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })
    );
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread,
    };
    const thread1 = buildThread({ id: "thread-1", updatedAt: 1_000 });
    const thread2 = buildThread({ id: "thread-2", updatedAt: 1_000 });
    const { result, rerender } = renderHook(
      ({ currentThread }) =>
        useThreadSessionState({
          desktopApi,
          thread: currentThread,
        }),
      {
        initialProps: {
          currentThread: thread2,
        },
      }
    );

    await waitForThreadHydration(result, "thread-2");
    rerender({ currentThread: thread1 });
    await waitForThreadHydration(result, "thread-1");

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/transientMessage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "transient:turn-1",
            role: "assistant",
            text: "Thread one thought.",
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/transientMessage/updated",
          params: {
            threadId: "thread-2",
            turnId: "turn-2",
            itemId: "transient:turn-2",
            role: "assistant",
            text: "Thread two thought.",
          },
        },
      });
    });

    expect(result.current.transientMessage?.text).toBe("Thread one thought.");
    expect(result.current.entries).toEqual([]);
    expect(result.current.messages).toEqual([]);

    rerender({ currentThread: thread2 });
    await waitForThreadHydration(result, "thread-2");

    expect(result.current.transientMessage?.text).toBe("Thread two thought.");

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-2",
            turnId: "turn-3",
            turn: {
              id: "turn-3",
              status: "in_progress",
            },
          },
        },
      });
    });

    expect(result.current.transientMessage).toBeUndefined();
    expect(result.current.transientMessages.map((message) => message.text)).toEqual([
      "Thread two thought.",
    ]);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/transientMessage/updated",
          params: {
            threadId: "thread-2",
            turnId: "turn-2",
            itemId: "transient:turn-2",
            role: "assistant",
            text: "Late thought from the previous turn.",
          },
        },
      });
    });

    expect(result.current.transientMessage).toBeUndefined();
    expect(result.current.transientMessages.map((message) => message.text)).toEqual([
      "Thread two thought.",
    ]);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/transientMessage/updated",
          params: {
            threadId: "thread-2",
            turnId: "turn-3",
            itemId: "transient:turn-3",
            role: "assistant",
            text: "Current turn thought.",
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-2",
            turnId: "turn-2",
            turn: {
              id: "turn-2",
              status: "completed",
              output: [],
            },
          },
        },
      });
    });

    expect(result.current.transientMessage?.text).toBe("Current turn thought.");

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/cancelled",
          params: {
            threadId: "thread-2",
            turnId: "turn-3",
            turn: {
              id: "turn-3",
              status: "cancelled",
            },
          },
        },
      });
    });

    expect(result.current.transientMessage).toBeUndefined();
    expect(result.current.transientMessages.map((message) => message.text)).toEqual([
      "Thread two thought.",
      "Current turn thought.",
    ]);

    rerender({ currentThread: thread1 });
    await waitForThreadHydration(result, "thread-1");

    expect(result.current.transientMessage?.text).toBe("Thread one thought.");

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/status/changed",
          params: {
            threadId: "thread-1",
            status: { type: "idle" },
          },
        },
      });
    });

    expect(result.current.transientMessage).toBeUndefined();
    expect(result.current.transientMessages.map((message) => message.text)).toEqual([
      "Thread one thought.",
    ]);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/transientMessage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "transient:turn-1",
            role: "assistant",
            text: "Thought before approval.",
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/requestApproval",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            requestId: "approval-1",
          },
        },
      });
    });

    expect(result.current.transientMessage).toBeUndefined();
    expect(result.current.transientMessages.map((message) => message.text)).toEqual([
      "Thread one thought.",
      "Thought before approval.",
    ]);
    expect(result.current.pendingStatusText).toBe("Waiting for approval");
  });

  it("retimestamps streamed final assistant messages when the turn completes", async () => {
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })
    );

    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(result.current.response?.replay.entries).toEqual([]);
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-1",
            turn: {
              id: "turn-1",
              status: "inProgress",
              startedAt: 1_763_500_100_000,
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/agentMessage/delta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "final-message",
            delta: "Final answer.",
            phase: "final",
          },
        },
      });
    });

    const pendingCreatedAt = result.current.pendingAssistantMessage?.createdAt;
    expect(pendingCreatedAt).toEqual(expect.any(Number));
    expect(pendingCreatedAt).not.toBe(1_763_500_520_000);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              id: "turn-1",
              status: "completed",
              startedAt: 1_763_500_100_000,
              completedAt: 1_763_500_520_000,
              output: [{ type: "text", text: "Final answer." }],
            },
          },
        },
      });
    });

    expect(result.current.entries).toEqual([
      expect.objectContaining({
        type: "message",
        id: "final-message",
        role: "assistant",
        phase: "final",
        text: "Final answer.",
        createdAt: 1_763_500_520_000,
        turn: expect.objectContaining({
          id: "turn-1",
          status: "completed",
          startedAt: 1_763_500_100_000,
          completedAt: 1_763_500_520_000,
        }),
      }),
    ]);
    expect(result.current.pendingAssistantMessage).toBeUndefined();
  });

  it("renders completed assistant message items without waiting for a transcript reread", async () => {
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [
            {
              type: "message" as const,
              id: `${threadId}-message-1`,
              role: "user" as const,
              text: "Automation run metadata...",
            },
          ],
          messages: [
            {
              id: `${threadId}-message-1`,
              role: "user" as const,
              text: "Automation run metadata...",
            },
          ],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })
    );

    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(result.current.entries).toHaveLength(1);
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-1",
            turn: {
              id: "turn-1",
              status: "inProgress",
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "assistant-message-1",
              type: "agentMessage",
              phase: "final_answer",
              text: "The automation result is ready.",
            },
          },
        },
      });
    });

    expect(
      result.current.entries.map((entry) =>
        entry.type === "message" ? `${entry.role}:${entry.text}` : entry.type
      )
    ).toEqual([
      "user:Automation run metadata...",
      "assistant:The automation result is ready.",
    ]);
    expect(
      result.current.entries.find(
        (entry) => entry.type === "message" && entry.role === "assistant"
      )
    ).toMatchObject({
      id: "assistant-message-1",
      phase: "final",
      turn: { id: "turn-1", status: "in_progress" },
    });
    expect(readThread).toHaveBeenCalledTimes(1);
  });

  it("keeps transient task monitor progress out of the transcript", async () => {
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })
    );

    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(result.current.response?.threadId).toBe("thread-1");
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "monitor:monitor-1",
            item: {
              id: "monitor-progress-1",
              type: "agentMessage",
              text: "Still running.",
              data: {
                source: "pwragent_task_monitor",
                monitorId: "monitor-1",
                monitorUsage: {
                  phase: "progress",
                  model: "gpt-5.4-mini",
                  tokenUsage: {
                    inputTokens: 1_000,
                    cachedInputTokens: 200,
                    outputTokens: 50,
                    reasoningOutputTokens: 10,
                  },
                },
                transient: true,
              },
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "monitor:monitor-1",
            item: {
              id: "monitor-progress-usage-1",
              type: "taskMonitorUsage",
              data: {
                source: "pwragent_task_monitor",
                monitorId: "monitor-1",
                monitorUsage: {
                  phase: "progress",
                  model: "gpt-5.4-mini",
                  tokenUsage: {
                    inputTokens: 2_000,
                    cachedInputTokens: 400,
                    outputTokens: 100,
                    reasoningOutputTokens: 20,
                  },
                },
                transient: true,
              },
            },
          },
        },
      });
    });

    expect(transcriptLabels(result.current.entries)).toEqual([]);
  });

  it("keeps completion monitor usage as top-level activity after hydration", async () => {
    const day = Date.UTC(2026, 10, 17);
    let now = day + 10_000;
    vi.spyOn(Date, "now").mockImplementation(() => now++);
    let readCount = 0;
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => {
        readCount += 1;
        return {
          backend: backend ?? "codex",
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries:
              readCount === 1
                ? []
                : [
                    {
                      type: "message" as const,
                      id: "assistant-final",
                      role: "assistant" as const,
                      text: "Parent processed monitor result.",
                      createdAt: day + 20_000,
                      turn: {
                        id: "parent-turn-1",
                        status: "completed" as const,
                      },
                    },
                  ],
            messages:
              readCount === 1
                ? []
                : [
                    {
                      id: "assistant-final",
                      role: "assistant" as const,
                      text: "Parent processed monitor result.",
                      createdAt: day + 20_000,
                    },
                  ],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          },
        };
      }
    );

    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread,
    };

    const initialThread = buildThread({ id: "thread-1", updatedAt: day + 1_000 });
    const updatedThread = buildThread({ id: "thread-1", updatedAt: day + 2_000 });
    const { result, rerender } = renderHook(
      ({ currentThread }) =>
        useThreadSessionState({
          desktopApi,
          thread: currentThread,
        }),
      {
        initialProps: {
          currentThread: initialThread,
        },
      }
    );

    await waitFor(() => {
      expect(result.current.response?.threadId).toBe("thread-1");
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "monitor:monitor-1",
            item: {
              id: "monitor-completion-usage-1",
              type: "taskMonitorUsage",
              data: {
                source: "pwragent_task_monitor",
                monitorId: "monitor-1",
                monitorUsage: {
                  phase: "completion",
                  model: "gpt-5.4-mini",
                  tokenUsage: {
                    inputTokens: 1_000,
                    cachedInputTokens: 200,
                    outputTokens: 50,
                    reasoningOutputTokens: 10,
                  },
                },
                transient: false,
              },
            },
          },
        },
      });
    });

    expect(transcriptLabels(result.current.entries)).toEqual([
      "activity:Monitor usage: 800 uncached in · 200 cached · 50 out (10 reasoning) · <$0.001 list price",
    ]);

    rerender({ currentThread: updatedThread });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(transcriptLabels(result.current.entries)).toEqual([
        "activity:Monitor usage: 800 uncached in · 200 cached · 50 out (10 reasoning) · <$0.001 list price",
        "message:Parent processed monitor result.",
      ]);
    });
  });

  it("persists completion monitor usage as durable transcript metadata", async () => {
    let agentEventHandler: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
    const readThread = vi.fn(async ({ backend, threadId }) => ({
      backend: backend ?? "codex",
      fetchedAt: Date.now(),
      threadId,
      replay: {
        entries: [],
        messages: [],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
    }));
    const persistThreadUsageActivity = vi.fn(async ({ backend, threadId, activity }) => ({
      backend,
      threadId,
      activityId: activity.id,
      persisted: true,
    }));
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      persistThreadUsageActivity,
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "monitor:monitor-1",
            item: {
              id: "monitor-completion-usage-1",
              type: "taskMonitorUsage",
              data: {
                source: "pwragent_task_monitor",
                monitorId: "monitor-1",
                monitorUsage: {
                  phase: "completion",
                  model: "gpt-5.4-mini",
                  tokenUsage: {
                    inputTokens: 1_000,
                    cachedInputTokens: 200,
                    outputTokens: 50,
                    reasoningOutputTokens: 10,
                  },
                },
                transient: false,
              },
            },
          },
        },
      });
    });

    expect(transcriptLabels(result.current.entries)).toEqual([
      "activity:Monitor usage: 800 uncached in · 200 cached · 50 out (10 reasoning) · <$0.001 list price",
    ]);
    expect(persistThreadUsageActivity).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      activity: expect.objectContaining({
        id: "monitor-completion-usage-1:usage",
        summary:
          "Monitor usage: 800 uncached in · 200 cached · 50 out (10 reasoning) · <$0.001 list price",
      }),
    });
  });

  it("keeps live read activity in receipt order between assistant messages", async () => {
    let now = 10_000;
    vi.spyOn(Date, "now").mockImplementation(() => now++);
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })
    );

    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(result.current.response?.replay.entries).toEqual([]);
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-1",
            turn: {
              id: "turn-1",
              status: "inProgress",
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/agentMessage/delta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "message-1",
            delta: "First commentary.",
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "read-1",
              type: "commandExecution",
              command: "sed -n '1,40p' src/one.ts",
              commandActions: [{ type: "read", path: "src/one.ts" }],
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/agentMessage/delta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "message-2",
            delta: "The first scan shows this is a deep brainstorm.",
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "read-2",
              type: "commandExecution",
              command: "rg -n transcript src",
              commandActions: [{ type: "search", path: "src" }],
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              id: "turn-1",
              status: "completed",
              output: [{ type: "text", text: "Final answer." }],
            },
          },
        },
      });
    });

    expect(
      result.current.entries.map((entry) =>
        entry.type === "message"
          ? `message:${entry.text}`
          : entry.type === "activity"
            ? `activity:${entry.summary}`
            : entry.type
      )
    ).toEqual([
      "message:First commentary.",
      "activity:Read one.ts",
      "message:The first scan shows this is a deep brainstorm.",
      "activity:Searched src",
      "message:Final answer.",
    ]);
    expect(
      result.current.entries
        .filter((entry) => entry.type === "message")
        .map((entry) => entry.phase)
    ).toEqual(["commentary", "commentary", "final"]);
  });

  it("preserves live receipt order when consecutive events share a wall-clock millisecond", async () => {
    vi.spyOn(Date, "now").mockReturnValue(50_000);
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })
    );

    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );
    await flushReactUpdates();

    await waitFor(() => {
      expect(result.current.response?.replay.entries).toEqual([]);
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-1",
            turn: { id: "turn-1", status: "inProgress" },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/agentMessage/delta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "message-1",
            phase: "final",
            delta: "First commentary.",
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "read-1",
              type: "commandExecution",
              command: "rg first src",
              commandActions: [{ type: "search", path: "src" }],
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/agentMessage/delta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "message-2",
            phase: "final",
            delta: "Second commentary.",
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "read-2",
              type: "commandExecution",
              command: "rg second src",
              commandActions: [{ type: "search", path: "src" }],
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/agentMessage/delta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "message-3",
            delta: "Third commentary.",
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: { id: "turn-1", status: "completed", durationMs: 70_000 },
          },
        },
      });
    });

    expect(
      result.current.entries.map((entry) =>
        entry.type === "message"
          ? `message:${entry.text}`
          : entry.type === "activity"
            ? `activity:${entry.summary}`
            : entry.type
      )
    ).toEqual([
      "message:First commentary.",
      "activity:Searched src",
      "message:Second commentary.",
      "activity:Searched src",
      "message:Third commentary.",
    ]);
    await flushReactUpdates();
  });

  it("starts a new live activity bucket after assistant messages completed into the response", async () => {
    let now = 80_000;
    vi.spyOn(Date, "now").mockImplementation(() => now++);
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })
    );

    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(result.current.response?.replay.entries).toEqual([]);
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-1",
            turn: { id: "turn-1", status: "inProgress" },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "read-1",
              type: "commandExecution",
              command: "sed -n '1,40p' src/one.ts",
              commandActions: [{ type: "read", path: "src/one.ts" }],
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "message-1",
              type: "agentMessage",
              phase: "commentary",
              text: "Starting to look through the project.",
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "read-2",
              type: "commandExecution",
              command: "rg -n transcript src",
              commandActions: [{ type: "search", path: "src" }],
            },
          },
        },
      });
    });

    expect(
      result.current.entries.map((entry) =>
        entry.type === "message"
          ? `message:${entry.text}`
          : entry.type === "activity"
            ? `activity:${entry.summary}:${entry.details.length}`
            : entry.type
      )
    ).toEqual([
      "activity:Read one.ts:1",
      "message:Starting to look through the project.",
      "activity:Searched src:1",
    ]);
  });

  it("keeps live activity between assistant messages after coarse hydration", async () => {
    let now = 30_000;
    vi.spyOn(Date, "now").mockImplementation(() => now++);
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const completedTurn = {
      id: "turn-1",
      status: "completed" as const,
      durationMs: 70_000,
    };
    const readThread = vi
      .fn()
      .mockImplementationOnce(
        async ({
          backend,
          threadId,
        }: {
          backend?: AppServerBackendKind;
          threadId: string;
        }) => ({
          backend: backend ?? "codex",
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries: [],
            messages: [],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          },
        })
      )
      .mockImplementationOnce(
        async ({
          backend,
          threadId,
        }: {
          backend?: AppServerBackendKind;
          threadId: string;
        }) => ({
          backend: backend ?? "codex",
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries: [
              {
                type: "message" as const,
                id: "message-1",
                role: "assistant" as const,
                phase: "commentary" as const,
                text: "First commentary.",
                createdAt: 1_000,
                turn: completedTurn,
              },
              {
                type: "message" as const,
                id: "message-2",
                role: "assistant" as const,
                phase: "commentary" as const,
                text: "Second commentary.",
                createdAt: 1_000,
                turn: completedTurn,
              },
              {
                type: "message" as const,
                id: "turn-1:assistant",
                role: "assistant" as const,
                phase: "final" as const,
                text: "Final answer.",
                createdAt: 1_000,
                turn: completedTurn,
              },
            ],
            messages: [
              {
                id: "message-1",
                role: "assistant" as const,
                text: "First commentary.",
                createdAt: 1_000,
              },
              {
                id: "message-2",
                role: "assistant" as const,
                text: "Second commentary.",
                createdAt: 1_000,
              },
              {
                id: "turn-1:assistant",
                role: "assistant" as const,
                text: "Final answer.",
                createdAt: 1_000,
              },
            ],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          },
        })
      );

    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread,
    };

    const { result, rerender } = renderHook(
      ({ thread }) =>
        useThreadSessionState({
          desktopApi,
          thread,
        }),
      {
        initialProps: {
          thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
        },
      }
    );

    await waitFor(() => {
      expect(result.current.response?.replay.entries).toEqual([]);
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-1",
            turn: {
              id: "turn-1",
              status: "inProgress",
              startedAt: 1_000,
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/agentMessage/delta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "message-1",
            delta: "First commentary.",
            phase: "commentary",
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "read-1",
              type: "commandExecution",
              command: "sed -n '1,40p' src/one.ts",
              commandActions: [{ type: "read", path: "src/one.ts" }],
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/agentMessage/delta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "message-2",
            delta: "Second commentary.",
            phase: "commentary",
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "read-2",
              type: "commandExecution",
              command: "rg -n transcript src",
              commandActions: [{ type: "search", path: "src" }],
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              id: "turn-1",
              status: "completed",
              durationMs: 70_000,
              output: [{ type: "text", text: "Final answer." }],
            },
          },
        },
      });
    });

    expect(transcriptLabels(result.current.entries)).toEqual([
      "message:First commentary.",
      "activity:Read one.ts",
      "message:Second commentary.",
      "activity:Searched src",
      "message:Final answer.",
    ]);

    rerender({ thread: buildThread({ id: "thread-1", updatedAt: 2_000 }) });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(transcriptLabels(result.current.entries)).toEqual([
        "message:First commentary.",
        "activity:Read one.ts",
        "message:Second commentary.",
        "activity:Searched src",
        "message:Final answer.",
      ]);
    });
  });

  it("keeps an observed prompt above hydrated work after a completed-turn refresh", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const liveTurn = {
      id: "turn-1",
      status: "in_progress" as const,
      startedAt: 1_000,
    };
    const completedTurn = {
      id: "turn-1",
      status: "completed" as const,
      startedAt: 1_000,
      completedAt: 5_000,
      durationMs: 4_000,
    };
    const readThread = vi
      .fn()
      .mockImplementationOnce(async ({ threadId }) =>
        readThreadResponse({
          entries: [],
          hasPreviousPage: false,
          supportsPagination: false,
          threadId,
        })
      )
      .mockImplementationOnce(async ({ threadId }) =>
        readThreadResponse({
          // Codex can return the just-finished tool aggregate before the
          // initiating prompt. The renderer had already observed the prompt
          // before the work, so this weaker hydration order must not win.
          entries: [
            {
              type: "activity" as const,
              id: "hydrated-tools",
              summary: "Used 1 tool",
              createdAt: 2_000,
              details: [
                {
                  id: "tool-1",
                  kind: "command" as const,
                  label: "Read the latest screenshot",
                  status: "completed" as const,
                },
              ],
              turn: completedTurn,
            },
            {
              type: "message" as const,
              id: "hydrated-user",
              role: "user" as const,
              text: "Show me the latest screenshot.",
              createdAt: 1_000,
              turn: completedTurn,
            },
            {
              type: "message" as const,
              id: "hydrated-commentary",
              role: "assistant" as const,
              phase: "commentary" as const,
              text: "I will fetch the latest capture.",
              createdAt: 1_500,
              turn: completedTurn,
            },
            {
              type: "message" as const,
              id: "hydrated-final",
              role: "assistant" as const,
              phase: "final" as const,
              text: "Here it is.",
              createdAt: 5_000,
              turn: completedTurn,
            },
          ],
          hasPreviousPage: false,
          supportsPagination: false,
          threadId,
        })
    );
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(
      ({ thread }) => useThreadSessionState({ desktopApi, thread }),
      {
        initialProps: {
          thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
        },
      }
    );

    await waitForThreadHydration(result);

    act(() => {
      result.current.upsertLiveTranscriptEntry({
        type: "message",
        id: "optimistic-user",
        role: "user",
        text: "Show me the latest screenshot.",
        createdAt: 1_000,
        turn: liveTurn,
      });
      result.current.upsertLiveTranscriptEntry({
        type: "message",
        id: "live-commentary",
        role: "assistant",
        phase: "commentary",
        text: "I will fetch the latest capture.",
        createdAt: 1_500,
        turn: liveTurn,
      });
      result.current.upsertLiveTranscriptEntry({
        type: "activity",
        id: "live-tools",
        summary: "Used 1 tool",
        createdAt: 2_000,
        details: [
          {
            id: "tool-1",
            kind: "command",
            label: "Read the latest screenshot",
            status: "completed",
          },
        ],
        turn: liveTurn,
      });
    });

    expect(transcriptLabels(result.current.entries)).toEqual([
      "message:Show me the latest screenshot.",
      "message:I will fetch the latest capture.",
      "activity:Used 1 tool",
    ]);

    act(() => {
      result.current.setActiveTurnId("turn-1");
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              ...completedTurn,
              output: [],
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(transcriptLabels(result.current.entries)).toEqual([
        "message:Show me the latest screenshot.",
        "message:I will fetch the latest capture.",
        "activity:Used 1 tool",
        "message:Here it is.",
      ]);
    });
  });

  it.each([2, 4])("keeps each of %i live Antigravity patches once through partial and complete replay", async (count) => {
    const backend = "acp:antigravity";
    const threadId = "antigravity-edits";
    const turn = { id: "edit-turn", status: "in_progress" as const };
    const thread = { ...buildThread({ id: threadId, updatedAt: 1_000 }), source: backend } as const;
    let listener: ((event: AgentEvent) => void) | undefined;
    let snapshot: AppServerThreadEntry[] = [];
    const readThread = vi.fn(async (): Promise<AppServerReadThreadResponse> => ({
      backend, threadId, fetchedAt: Date.now(),
      replay: {
        entries: snapshot, messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    }));
    const desktopApi: DesktopApi = {
      onAgentEvent: (handler) => { listener = handler; return () => undefined; },
      readThread,
    };
    const calls = Array.from({ length: count }, (_, index) => ({
      id: `call-${index}`, title: "Edited rules.md", path: "/work/rules.md",
      fileDiff: { kind: "update" as const, diff: `patch-${index}`, additions: 1, removals: 1 },
    }));
    const replay = calls.map((call, index): AppServerThreadActivityEntry => ({
      type: "activity", id: call.id, summary: call.title, status: "completed",
      createdAt: 2000 + index, turn,
      details: [{
        id: call.id, kind: "write", label: call.title, path: call.path,
        fileDiff: call.fileDiff, status: "completed",
      }],
    }));
    const { result, rerender } = renderHook(
      ({ selected }) => useThreadSessionState({ desktopApi, thread: selected }),
      { initialProps: { selected: thread } },
    );
    const visiblePatches = () => result.current.entries.flatMap((entry) =>
      entry.type === "activity" ? entry.details.map((detail) => detail.fileDiff?.diff) : []);
    const expected = calls.map((call) => call.fileDiff.diff);
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => {
      for (const call of calls) {
        listener?.({ backend, notification: { method: "item/completed", params: {
          threadId, turnId: turn.id,
          item: { ...call, type: "commandExecution", acpFileEdit: true, status: "completed" },
        } } });
      }
    });
    expect(visiblePatches()).toEqual(expected);

    for (const [index, received] of [1, count].entries()) {
      snapshot = replay.slice(0, received);
      rerender({ selected: { ...thread, updatedAt: 3_000 + index } });
      await waitFor(() => {
        expect(result.current.entries.some((entry) => entry.id === replay[received - 1]?.id)).toBe(true);
        expect(visiblePatches()).toEqual(expected);
      });
    }
  });

  it("does not delete edited file diffs when a later hydration omits them", async () => {
    let now = 40_000;
    vi.spyOn(Date, "now").mockImplementation(() => now++);
    const turn = {
      id: "turn-1",
      status: "completed" as const,
      durationMs: 70_000,
    };
    const liveDiff = [
      "diff --git a/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts b/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
      "--- a/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
      "+++ b/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
      "@@ -113,2 +113,1 @@",
      "-<<<<<<< HEAD",
      "-function appendMessageEntries(",
      "+function messageMatchesOptimisticEntry(",
    ].join("\n");
    const hydratedDiffActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "persisted-diff-1",
      summary: "Edited 1 file, +1, -2",
      createdAt: 1_000,
      details: [
        {
          id: "persisted-diff-detail-1",
          kind: "write",
          label: "Update useThreadSessionState.ts",
          path: "apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
          fileDiff: {
            kind: "update",
            diff: liveDiff,
            additions: 1,
            removals: 2,
          },
        },
      ],
      turn,
    };
    const readThread = vi
      .fn()
      .mockImplementationOnce(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }))
      .mockImplementationOnce(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [hydratedDiffActivity],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }))
      .mockImplementationOnce(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [
            {
              type: "message" as const,
              id: "assistant-final-1",
              role: "assistant" as const,
              phase: "final" as const,
              text: "Rebase completed and checks are green.",
              createdAt: 2_000,
              turn,
            },
          ],
          messages: [
            {
              id: "assistant-final-1",
              role: "assistant" as const,
              text: "Rebase completed and checks are green.",
              createdAt: 2_000,
            },
          ],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }));

    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };

    const { result, rerender } = renderHook(
      ({ thread }) =>
        useThreadSessionState({
          desktopApi,
          thread,
        }),
      {
        initialProps: {
          thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
        },
      }
    );

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(1);
    });

    act(() => {
      result.current.upsertLiveTranscriptEntry({
        ...hydratedDiffActivity,
        id: "live-diff-turn-1",
        createdAt: 1_500,
      });
    });

    expect(transcriptLabels(result.current.entries)).toEqual([
      "activity:Edited 1 file, +1, -2",
    ]);

    rerender({ thread: buildThread({ id: "thread-1", updatedAt: 2_000 }) });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(transcriptLabels(result.current.entries)).toEqual([
        "activity:Edited 1 file, +1, -2",
      ]);
    });

    rerender({ thread: buildThread({ id: "thread-1", updatedAt: 3_000 }) });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(3);
    });
    await waitFor(() => {
      expect(transcriptLabels(result.current.entries)).toEqual([
        "activity:Edited 1 file, +1, -2",
        "message:Rebase completed and checks are green.",
      ]);
    });

    const editedActivity = result.current.entries.find(
      (entry): entry is AppServerThreadActivityEntry =>
        entry.type === "activity" && entry.summary === "Edited 1 file, +1, -2"
    );
    expect(editedActivity?.details[0]?.fileDiff?.diff).toBe(liveDiff);
  });

  it("only carries forward edited file diffs for the current turn", async () => {
    let now = 50_000;
    vi.spyOn(Date, "now").mockImplementation(() => now++);
    const previousTurn = {
      id: "turn-previous",
      status: "completed" as const,
      durationMs: 70_000,
    };
    const currentTurn = {
      id: "turn-current",
      status: "completed" as const,
      durationMs: 80_000,
    };
    const nextTurn = {
      id: "turn-next",
      status: "completed" as const,
      durationMs: 90_000,
    };
    const previousDiff = "diff --git a/old.ts b/old.ts\n--- a/old.ts\n+++ b/old.ts";
    const currentDiff = "diff --git a/current.ts b/current.ts\n--- a/current.ts\n+++ b/current.ts";
    const previousDiffActivity = diffActivity({
      id: "previous-diff",
      summary: "Edited 5 files, +204, -2",
      diff: previousDiff,
      turn: previousTurn,
    });
    const currentDiffActivity = diffActivity({
      id: "current-diff",
      summary: "Edited 6 files, +58, -46",
      diff: currentDiff,
      turn: currentTurn,
    });
    const readThread = vi
      .fn()
      .mockImplementationOnce(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [previousDiffActivity],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }))
      .mockImplementationOnce(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [
            {
              type: "message" as const,
              id: "assistant-final-current",
              role: "assistant" as const,
              phase: "final" as const,
              text: "Current turn is complete.",
              createdAt: 2_000,
              turn: currentTurn,
            },
          ],
          messages: [
            {
              id: "assistant-final-current",
              role: "assistant" as const,
              text: "Current turn is complete.",
              createdAt: 2_000,
            },
          ],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }))
      .mockImplementationOnce(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [
            {
              type: "message" as const,
              id: "assistant-final-next",
              role: "assistant" as const,
              phase: "final" as const,
              text: "Next turn is complete.",
              createdAt: 3_000,
              turn: nextTurn,
            },
          ],
          messages: [
            {
              id: "assistant-final-next",
              role: "assistant" as const,
              text: "Next turn is complete.",
              createdAt: 3_000,
            },
          ],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }));

    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };

    const { result, rerender } = renderHook(
      ({ thread }) =>
        useThreadSessionState({
          desktopApi,
          thread,
        }),
      {
        initialProps: {
          thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
        },
      }
    );

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(transcriptLabels(result.current.entries)).toEqual([
        "activity:Edited 5 files, +204, -2",
      ]);
    });

    act(() => {
      result.current.upsertLiveTranscriptEntry(currentDiffActivity);
    });

    expect(transcriptLabels(result.current.entries)).toEqual([
      "activity:Edited 5 files, +204, -2",
      "activity:Edited 6 files, +58, -46",
    ]);

    rerender({ thread: buildThread({ id: "thread-1", updatedAt: 2_000 }) });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(transcriptLabels(result.current.entries)).toEqual([
        "message:Current turn is complete.",
        "activity:Edited 6 files, +58, -46",
      ]);
    });

    rerender({ thread: buildThread({ id: "thread-1", updatedAt: 3_000 }) });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(3);
    });
    await waitFor(() => {
      expect(transcriptLabels(result.current.entries)).toEqual([
        "message:Next turn is complete.",
      ]);
    });
  });

  it("drops stale completed live work when a newer turn hydrates without it", async () => {
    let now = 80_000;
    vi.spyOn(Date, "now").mockImplementation(() => now++);
    const oldTurn = {
      id: "turn-old",
      status: "completed" as const,
      durationMs: 197_000,
    };
    const newerTurn = {
      id: "turn-newer",
      status: "completed" as const,
      durationMs: 35_000,
    };
    const staleLiveActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "live-tools-turn-old",
      summary: "Explored 36 items · Used 3 tools",
      createdAt: 1_500,
      details: [
        {
          id: "old-tool-detail",
          kind: "read",
          label: "Read package.json",
        },
      ],
      turn: oldTurn,
    };
    const readThread = vi
      .fn()
      .mockImplementationOnce(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [
            {
              type: "message" as const,
              id: "assistant-final-old",
              role: "assistant" as const,
              phase: "final" as const,
              text: "Old turn is complete.",
              createdAt: 2_000,
              turn: oldTurn,
            },
          ],
          messages: [
            {
              id: "assistant-final-old",
              role: "assistant" as const,
              text: "Old turn is complete.",
              createdAt: 2_000,
            },
          ],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }))
      .mockImplementationOnce(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [
            {
              type: "message" as const,
              id: "user-newer",
              role: "user" as const,
              text: "We have the latest grammy version right?",
              createdAt: 3_000,
              turn: newerTurn,
            },
            {
              type: "message" as const,
              id: "assistant-final-newer",
              role: "assistant" as const,
              phase: "final" as const,
              text: "Yes. The repo is on the latest published grammy.",
              createdAt: 4_000,
              turn: newerTurn,
            },
          ],
          messages: [
            {
              id: "user-newer",
              role: "user" as const,
              text: "We have the latest grammy version right?",
              createdAt: 3_000,
            },
            {
              id: "assistant-final-newer",
              role: "assistant" as const,
              text: "Yes. The repo is on the latest published grammy.",
              createdAt: 4_000,
            },
          ],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }));

    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };

    const { result, rerender } = renderHook(
      ({ thread }) =>
        useThreadSessionState({
          desktopApi,
          thread,
        }),
      {
        initialProps: {
          thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
        },
      }
    );

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(transcriptLabels(result.current.entries)).toEqual([
        "message:Old turn is complete.",
      ]);
    });

    act(() => {
      result.current.upsertLiveTranscriptEntry(staleLiveActivity);
    });

    expect(transcriptLabels(result.current.entries)).toEqual([
      "activity:Explored 36 items · Used 3 tools",
      "message:Old turn is complete.",
    ]);

    rerender({ thread: buildThread({ id: "thread-1", updatedAt: 2_000 }) });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(transcriptLabels(result.current.entries)).toEqual([
        "message:We have the latest grammy version right?",
        "message:Yes. The repo is on the latest published grammy.",
      ]);
    });
  });

  it("keeps retained completed work beside its older turn while a newer turn streams", async () => {
    const olderTurn = {
      id: "turn-older",
      status: "completed" as const,
      startedAt: 1_000,
      completedAt: 2_000,
    };
    const newerTurn = {
      id: "turn-newer",
      status: "in_progress" as const,
      startedAt: 3_000,
    };
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(readThreadResponse({
        entries: [{
          ...messageEntry({
            id: "newer-commentary",
            text: "I am working on the next turn.",
            createdAt: 3_100,
          }),
          phase: "commentary" as const,
          turn: newerTurn,
        }],
        hasPreviousPage: true,
        previousCursor: "older-turn",
        threadStatus: "active",
      }))
      .mockResolvedValueOnce(readThreadResponse({
        entries: [{
          ...messageEntry({
            id: "older-final",
            text: "The older turn is complete.",
            createdAt: 2_000,
          }),
          phase: "final" as const,
          turn: olderTurn,
        }],
        hasPreviousPage: false,
      }));
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);
    await act(async () => {
      await result.current.loadOlder();
    });
    expect(transcriptLabels(result.current.entries)).toEqual([
      "message:The older turn is complete.",
      "message:I am working on the next turn.",
    ]);

    act(() => {
      result.current.upsertLiveTranscriptEntry({
        type: "activity",
        id: "older-retained-work",
        summary: "Edited 18 files, +764, -41",
        createdAt: 1_500,
        status: "completed",
        details: [{
          id: "older-retained-work-detail",
          kind: "write",
          label: "Update old-turn.ts",
        }],
        turn: olderTurn,
      });
    });

    expect(transcriptLabels(result.current.entries)).toEqual([
      "activity:Edited 18 files, +764, -41",
      "message:The older turn is complete.",
      "message:I am working on the next turn.",
    ]);
  });

  it("preserves session-owned live activity across thread switches and hydration", async () => {
    let now = 20_000;
    vi.spyOn(Date, "now").mockImplementation(() => now++);
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries:
            threadId === "thread-1"
              ? [
                  {
                    type: "message" as const,
                    id: "thread-1-history",
                    role: "assistant" as const,
                    text: "Hydrated response without rich live activity.",
                  },
                ]
              : [],
          messages:
            threadId === "thread-1"
              ? [
                  {
                    id: "thread-1-history",
                    role: "assistant" as const,
                    text: "Hydrated response without rich live activity.",
                  },
                ]
              : [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })
    );

    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread,
    };

    const thread1 = buildThread({ id: "thread-1", updatedAt: 1_000 });
    const thread1Updated = buildThread({ id: "thread-1", updatedAt: 2_000 });
    const thread2 = buildThread({ id: "thread-2", updatedAt: 1_500 });
    const { result, rerender } = renderHook(
      ({ thread }) =>
        useThreadSessionState({
          desktopApi,
          thread,
        }),
      {
        initialProps: {
          thread: thread1,
        },
      }
    );

    await waitFor(() => {
      expect(result.current.entries).toHaveLength(1);
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-1",
            turn: {
              id: "turn-1",
              status: "inProgress",
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "read-1",
              type: "commandExecution",
              command: "sed -n '1,40p' src/one.ts",
              commandActions: [{ type: "read", path: "src/one.ts" }],
            },
          },
        },
      });
    });

    expect(result.current.entries.map((entry) => entry.id)).toEqual([
      "thread-1-history",
      "live-tools-turn-1-1",
    ]);

    rerender({ thread: thread2 });

    await waitFor(() => {
      expect(result.current.response?.threadId).toBe("thread-2");
    });

    rerender({ thread: thread1Updated });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledWith({
      display: { resource: "transcript", deferReasoningBodies: true },
        backend: "codex",
        threadId: "thread-1",
      });
    });
    await waitFor(() => {
      expect(result.current.entries.map((entry) => entry.id)).toEqual([
        "thread-1-history",
        "live-tools-turn-1-1",
      ]);
    });
  });

  it("keeps streamed assistant commentary below the optimistic user prompt", async () => {
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [
            {
              type: "message" as const,
              id: "history-1",
              role: "assistant" as const,
              text: "Earlier thread context.",
            },
          ],
          messages: [
            {
              id: "history-1",
              role: "assistant" as const,
              text: "Earlier thread context.",
            },
          ],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })
    );

    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(result.current.response?.replay.entries).toHaveLength(1);
    });

    act(() => {
      result.current.addOptimisticUserMessage("Please keep the reply under this prompt.");
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/agentMessage/delta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "message-1",
            delta: "First commentary.",
            phase: "commentary",
          },
        },
      });
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/agentMessage/delta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "message-2",
            delta: "Second commentary.",
            phase: "commentary",
          },
        },
      });
    });

    expect(
      result.current.entries.map((entry) =>
        entry.type === "message" ? `${entry.role}:${entry.text}` : entry.type
      )
    ).toEqual([
      "assistant:Earlier thread context.",
      "user:Please keep the reply under this prompt.",
      "assistant:First commentary.",
    ]);
    expect(result.current.pendingAssistantMessage?.text).toBe("Second commentary.");
  });

  it("hydrates unphased streamed assistant text after completion", async () => {
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    let readCount = 0;
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => {
        readCount += 1;
        return {
          backend: backend ?? "codex",
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries:
              readCount > 1
                ? [
                    {
                      type: "message" as const,
                      id: "hydrated-final",
                      role: "assistant" as const,
                      phase: "final" as const,
                      text: "Hydrated final answer.",
                      turn: {
                        id: "turn-1",
                        status: "completed" as const,
                      },
                    },
                  ]
                : [],
            messages:
              readCount > 1
                ? [
                    {
                      id: "hydrated-final",
                      role: "assistant" as const,
                      text: "Hydrated final answer.",
                    },
                  ]
                : [],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          },
        };
      }
    );

    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(result.current.response?.replay.entries).toEqual([]);
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/agentMessage/delta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "message-1",
            delta: "Hydrated final answer.",
          },
        },
      });
    });

    expect(result.current.pendingAssistantMessage?.phase).toBeUndefined();

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              id: "turn-1",
              status: "completed",
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(result.current.entries).toEqual([
        expect.objectContaining({
          id: "hydrated-final",
          phase: "final",
          text: "Hydrated final answer.",
        }),
      ]);
    });
  });

  it("tracks thinking state for a nonselected thread until the turn completes", async () => {
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })
    );

    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-2", updatedAt: 1_500 }),
      })
    );

    await waitFor(() => {
      expect(result.current.response?.threadId).toBe("thread-2");
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-1",
            turn: {
              id: "turn-1",
              status: "inProgress",
            },
          },
        },
      });
    });

    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBe(true);

    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              id: "turn-1",
              status: "completed",
              output: [{ type: "text", text: "Finished background work." }],
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();
    });
  });

  it("rereads an interacted thread when updatedAt changed on reselect", async () => {
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [
            {
              type: "message" as const,
              id: `${threadId}-message-1`,
              role: "assistant" as const,
              text: `Loaded ${threadId}`,
            },
          ],
          messages: [
            {
              id: `${threadId}-message-1`,
              role: "assistant" as const,
              text: `Loaded ${threadId}`,
            },
          ],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })
    );

    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };

    const thread1 = buildThread({ id: "thread-1", updatedAt: 1_000 });
    const thread1Updated = buildThread({ id: "thread-1", updatedAt: 2_000 });
    const thread2 = buildThread({ id: "thread-2", updatedAt: 1_500 });

    const { result, rerender } = renderHook(
      ({ thread }) =>
        useThreadSessionState({
          desktopApi,
          thread,
        }),
      {
        initialProps: {
          thread: thread1,
        },
      }
    );

    await waitFor(() => {
      expect(result.current.entries).toHaveLength(1);
    });

    expect(readThread).toHaveBeenCalledTimes(1);
    expect(readThread).toHaveBeenNthCalledWith(1, {
      display: { resource: "transcript", deferReasoningBodies: true },
      backend: "codex",
      threadId: "thread-1",
    });

    act(() => {
      result.current.setActiveTurnId("turn-1");
      result.current.setActiveTurnId(undefined);
    });

    rerender({ thread: thread2 });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });

    expect(readThread).toHaveBeenNthCalledWith(2, {
      display: { resource: "transcript", deferReasoningBodies: true },
      backend: "codex",
      threadId: "thread-2",
    });

    rerender({ thread: thread1Updated });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(3);
    });

    expect(readThread).toHaveBeenNthCalledWith(3, {
      display: { resource: "transcript", deferReasoningBodies: true },
      backend: "codex",
      threadId: "thread-1",
    });
  });

  it("rereads an interacted thread when the cached transcript is still empty", async () => {
    const readThread = vi
      .fn()
      .mockImplementationOnce(
        async ({
          backend,
          threadId,
        }: {
          backend?: AppServerBackendKind;
          threadId: string;
        }) => ({
          backend: backend ?? "codex",
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries: [],
            messages: [],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          },
        })
      )
      .mockImplementationOnce(
        async ({
          backend,
          threadId,
        }: {
          backend?: AppServerBackendKind;
          threadId: string;
        }) => ({
          backend: backend ?? "codex",
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries: [
              {
                type: "message" as const,
                id: `${threadId}-message-1`,
                role: "user" as const,
                text: "hello from launchpad",
              },
              {
                type: "message" as const,
                id: `${threadId}-message-2`,
                role: "assistant" as const,
                text: "captured after refresh",
              },
            ],
            messages: [
              {
                id: `${threadId}-message-1`,
                role: "user" as const,
                text: "hello from launchpad",
              },
              {
                id: `${threadId}-message-2`,
                role: "assistant" as const,
                text: "captured after refresh",
              },
            ],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          },
        })
      );

    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };

    const thread = buildThread({ id: "thread-1", updatedAt: 1_000 });
    const updatedThread = buildThread({ id: "thread-1", updatedAt: 2_000 });

    const { result, rerender } = renderHook(
      ({ currentThread }) =>
        useThreadSessionState({
          desktopApi,
          thread: currentThread,
        }),
      {
        initialProps: {
          currentThread: thread,
        },
      }
    );

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(1);
    });
    expect(result.current.entries).toHaveLength(0);

    act(() => {
      result.current.setActiveTurnId("turn-1");
      result.current.setActiveTurnId(undefined);
    });

    rerender({ currentThread: updatedThread });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(result.current.entries).toHaveLength(2);
    });
  });

  it("rereads an empty transcript after turn completion even when updatedAt is unchanged", async () => {
    const agentEventListeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const readThread = vi
      .fn()
      .mockImplementationOnce(
        async ({
          backend,
          threadId,
        }: {
          backend?: AppServerBackendKind;
          threadId: string;
        }) => ({
          backend: backend ?? "codex",
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries: [],
            messages: [],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          },
        })
      )
      .mockImplementationOnce(
        async ({
          backend,
          threadId,
        }: {
          backend?: AppServerBackendKind;
          threadId: string;
        }) => ({
          backend: backend ?? "codex",
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries: [
              {
                type: "message" as const,
                id: `${threadId}-message-1`,
                role: "user" as const,
                text: "hello from launchpad",
              },
              {
                type: "message" as const,
                id: `${threadId}-message-2`,
                role: "assistant" as const,
                text: "captured after refresh",
              },
            ],
            messages: [
              {
                id: `${threadId}-message-1`,
                role: "user" as const,
                text: "hello from launchpad",
              },
              {
                id: `${threadId}-message-2`,
                role: "assistant" as const,
                text: "captured after refresh",
              },
            ],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          },
        })
      );

    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => {
          agentEventListeners.delete(listener);
        };
      },
      readThread,
    };

    const thread = buildThread({ id: "thread-1", updatedAt: 2_000 });

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread,
      })
    );

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(1);
    });
    expect(result.current.entries).toHaveLength(0);

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              turn: {
                id: "turn-1",
                status: "completed",
                output: [],
              },
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(result.current.entries).toHaveLength(2);
    });
  });

  it.each(["latest", "details", "older", "expired"] as const)(
    "retries only the failed %s transcript operation for the current remote owner",
    async (operation) => {
      const target = { scope: "remote" as const, instanceId: "owner" };
      const thread: NavigationThreadSummary = {
        ...buildThread({ id: "thread-1", updatedAt: 1_000 }),
        federation: { ref: { backend: "codex", target, threadId: "thread-1" }, instanceLabel: "M4", capabilities: ["thread_detail"] },
      };
      const page = (id: string, cursor?: string) => readThreadResponse({
        entries: [messageEntry({ id, createdAt: id === "old" ? 500 : 1000, text: id })],
        hasPreviousPage: !!cursor, previousCursor: cursor,
      });
      const code = operation === "expired" ? WireErrorCode.ERR_CURSOR_EXPIRED : WireErrorCode.ERR_OVERLOADED_BUSY;
      // A misleading printable message must never choose a retry path.
      const failure = Object.assign(new Error("PWF3 request failed (1025)"), { code });
      const readThread = vi.fn();
      if (operation !== "latest") readThread.mockResolvedValueOnce({ ...page("current", "c1"), replayRevision: "old" });
      if (operation === "expired") readThread.mockResolvedValueOnce(page("old", "c2"));
      readThread.mockRejectedValueOnce(failure).mockResolvedValue(page("recovered", "c3"));
      const desktopApi: DesktopApi = { onAgentEvent: () => () => undefined, readThread };
      const { result, rerender } = renderHook(({ suspended }) =>
        useThreadSessionState({ desktopApi, thread, suspended }), { initialProps: { suspended: false } });
      if (operation !== "latest") {
        await waitForThreadHydration(result);
        if (operation === "expired") await act(() => result.current.loadOlder());
        await act(() => operation === "details" ? result.current.loadDetails() : result.current.loadOlder());
      }
      await waitFor(() => expect(result.current.error).toBe(failure.message));
      const before = readThread.mock.calls.length;
      const failedRequest = readThread.mock.lastCall![0];
      if (operation !== "latest") expect(transcriptLabels(result.current.entries)).toContain("message:current");
      rerender({ suspended: false });
      const retry = result.current.readFailure?.retry;
      expect(retry).toBeTypeOf("function");
      expect(readThread).toHaveBeenCalledTimes(before);
      await act(async () => { await Promise.all([retry!(), retry!()]); });
      expect(readThread).toHaveBeenCalledTimes(before + 1);
      const sent = readThread.mock.lastCall![0];
      expect(sent).toMatchObject({ threadId: thread.id, federationTarget: target });
      if (operation === "expired") {
        expect(failedRequest.before).toBe("c2");
        expect(sent.before).toBeUndefined();
        expect(sent.knownRevision).toBe("");
        expect(result.current.response?.replay.pagination.previousCursor).toBe("c3");
      } else {
        expect(sent).toEqual(failedRequest);
      }
      expect(result.current.error).toBeUndefined();
      expect(result.current.readFailure).toBeUndefined();
      expect(transcriptLabels(result.current.entries)).toContain("message:recovered");
      await act(() => retry!());
      expect(readThread).toHaveBeenCalledTimes(before + 1);
    },
  );

  it("retires a read retry during a remote health check, including the previous button", async () => {
    const thread: NavigationThreadSummary = {
      ...buildThread({ id: "thread-1", updatedAt: 1_000 }),
      federation: {
        ref: { backend: "codex", target: { scope: "remote", instanceId: "peer" }, threadId: "thread-1" },
        instanceLabel: "Studio", capabilities: ["thread_detail"],
      },
    };
    const readThread = vi.fn().mockRejectedValue(new Error("Command receipt unavailable"));
    const desktopApi: DesktopApi = { onAgentEvent: () => () => undefined, readThread };
    const { result, rerender } = renderHook(({ suspended }) => useThreadSessionState({ desktopApi, thread, suspended }),
      { initialProps: { suspended: false } });
    await waitFor(() => expect(result.current.error).toBeDefined());
    const retry = result.current.readFailure?.retry;
    expect(retry).toBeTypeOf("function");
    rerender({ suspended: true });
    expect(result.current.readFailure?.retry).toBeUndefined();
    await act(() => retry!());
    expect(readThread).toHaveBeenCalledTimes(1);
  });

  it("retires a read retry on selection of the same thread id at a different owner", async () => {
    const remote = (instanceId: string): NavigationThreadSummary => ({
      ...buildThread({ id: "thread-1", updatedAt: 1_000 }),
      federation: {
        ref: { backend: "codex", target: { scope: "remote", instanceId }, threadId: "thread-1" },
        instanceLabel: instanceId, capabilities: ["thread_detail"],
      },
    });
    const readThread = vi.fn().mockRejectedValue(new Error("Command receipt unavailable"));
    const desktopApi: DesktopApi = { onAgentEvent: () => () => undefined, readThread };
    const { result, rerender } = renderHook(({ thread }) => useThreadSessionState({ desktopApi, thread }),
      { initialProps: { thread: remote("original") } });
    await waitFor(() => expect(result.current.error).toBeDefined());
    const retry = result.current.readFailure?.retry;
    expect(retry).toBeTypeOf("function");
    rerender({ thread: remote("other") });
    await waitFor(() => expect(result.current.error).toBeDefined());
    await act(() => retry!());
    expect(readThread.mock.calls.map(([request]) => request.federationTarget.instanceId)).toEqual(["original", "other"]);
  });

  it("surfaces a failed transcript read once per thread version", async () => {
    const readThread = vi.fn(async () => {
      throw new Error(
        "json-rpc error (-32603): failed to locate rollout for thread thread-1"
      );
    });

    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };

    const thread = buildThread({ id: "thread-1", updatedAt: 1_000 });
    const updatedThread = buildThread({ id: "thread-1", updatedAt: 2_000 });

    const { result, rerender } = renderHook(
      ({ currentThread }) =>
        useThreadSessionState({
          desktopApi,
          thread: currentThread,
        }),
      {
        initialProps: {
          currentThread: thread,
        },
      }
    );

    await waitFor(() => {
      expect(result.current.error).toBe(
        "json-rpc error (-32603): failed to locate rollout for thread thread-1"
      );
    });
    expect(readThread).toHaveBeenCalledTimes(1);

    rerender({ currentThread: thread });

    await act(async () => {
      await Promise.resolve();
    });
    expect(readThread).toHaveBeenCalledTimes(1);

    rerender({ currentThread: updatedThread });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
  });

  it("retries a failed transcript read after the thread is reselected", async () => {
    const thread = buildThread({ id: "thread-1", updatedAt: 1_000 });
    const readThread = vi
      .fn()
      .mockRejectedValueOnce(new Error("Federation peer is not connected"))
      .mockResolvedValueOnce(readThreadResponse({
        entries: [messageEntry({
          createdAt: 1_000,
          id: "recovered-message",
          text: "Remote thread recovered.",
        })],
        hasPreviousPage: false,
      }));
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };

    const { result, rerender } = renderHook(
      ({ currentThread }) =>
        useThreadSessionState({
          desktopApi,
          thread: currentThread,
        }),
      {
        initialProps: {
          currentThread: thread as NavigationThreadSummary | undefined,
        },
      },
    );

    await waitFor(() => {
      expect(result.current.error).toBe("Federation peer is not connected");
    });
    expect(readThread).toHaveBeenCalledTimes(1);

    rerender({ currentThread: undefined });
    rerender({ currentThread: thread });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(result.current.error).toBeUndefined();
      expect(result.current.messages).toEqual([
        expect.objectContaining({
          id: "recovered-message",
          text: "Remote thread recovered.",
        }),
      ]);
    });
  });

  it("keeps thinking visible during metadata notifications for an active turn", async () => {
    const agentEventListeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => {
          agentEventListeners.delete(listener);
        };
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      result.current.setActiveTurnId("turn-1");
      result.current.setPendingStatusText("Thinking");
    });

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "thread/tokenUsage/updated",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              tokenUsage: {
                modelContextWindow: 258400,
              },
            },
          },
        });
        listener({
          backend: "codex",
          notification: {
            method: "account/rateLimits/updated",
            params: {
              rateLimits: {
                limitId: "codex",
                planType: "pro",
              },
            },
          },
        });
        listener({
          backend: "codex",
          notification: {
            method: "item/commandExecution/outputDelta",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              itemId: "call-1",
              delta: "To github.com:pwrdrvr/PwrAgent.git\n",
            },
          },
        });
      }
    });

    expect(result.current.pendingStatusText).toBe("Thinking");
    expect(result.current.activeTurnId).toBe("turn-1");
  });

  it("stores token usage updates as session-owned transcript entries", async () => {
    let agentEventHandler: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      result.current.setActiveTurnId("turn-1");
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            tokenUsage: {
              last_token_usage: {
                input_tokens: 1_200,
                cached_input_tokens: 200,
                output_tokens: 50,
                reasoning_output_tokens: 10,
              },
            },
          },
        },
      });
    });

    expect(result.current.entries).toEqual([]);
    expect(result.current.runningTurnUsageText).toBeUndefined();

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              id: "turn-1",
              status: "completed",
              output: [{ type: "text", text: "Done." }],
            },
          },
        },
      });
    });

    expect(transcriptLabels(result.current.entries)).toEqual([
      "message:Done.",
      "activity:Latest request usage: 1,000 uncached in · 200 cached · 50 out (10 reasoning)",
    ]);
    expect(result.current.entries.at(-1)).toMatchObject({
      id: "live-token-usage-turn-1",
      turn: {
        id: "turn-1",
        status: "completed",
      },
    });
  });

  it("prices token usage with Fast priority rates from thread settings", async () => {
    let agentEventHandler: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: {
          ...buildThread({ id: "thread-1", updatedAt: 1_000 }),
          fastMode: true,
          model: "gpt-5.5",
        },
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            tokenUsage: {
              total: {
                inputTokens: 27_697,
                cachedInputTokens: 10_112,
                outputTokens: 95,
              },
            },
          },
        },
      });
    });

    const usageEntry = result.current.entries[0];
    expect(usageEntry?.type).toBe("activity");
    expect(usageEntry?.type === "activity" ? usageEntry.summary : undefined).toBe(
      "Usage: 17,585 uncached in · 10,112 cached · 95 out · $0.24 list price",
    );
    expect(usageEntry?.type === "activity" ? usageEntry.details.at(-1)?.label : undefined).toBe(
      "Cost: $0.24 list price for GPT-5.5 Fast (Priority)",
    );
  });

  it("updates pricing from live pricing notifications without rereading the thread", async () => {
    let agentEventHandler: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
    const readThread = vi.fn<NonNullable<DesktopApi["readThread"]>>(
      async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        pricing: {
          lines: [],
          summaries: [],
        },
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    );
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);
    expect(result.current.response?.pricing?.summaries).toEqual([]);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            tokenUsage: {
              last_token_usage: {
                input_tokens: 1_200,
                cached_input_tokens: 200,
                output_tokens: 50,
                reasoning_output_tokens: 10,
              },
            },
          },
        },
      });
    });
    expect(result.current.response?.pricing?.summaries).toEqual([]);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/pricing/updated",
          params: {
            threadId: "thread-1",
            pricing: {
              lines: [],
              summaries: [
                {
                  backend: "codex",
                  provider: "openai",
                  threadId: "thread-1",
                  currency: "USD",
                  inputTokens: 1_200,
                  uncachedInputTokens: 1_000,
                  cachedInputTokens: 200,
                  outputTokens: 50,
                  reasoningOutputTokens: 10,
                  totalTokens: 1_260,
                  totalCostMicros: 7_250,
                  usageLineCount: 1,
                  pricedUsageLineCount: 1,
                  unpricedUsageLineCount: 0,
                  updatedAt: Date.now(),
                },
              ],
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(result.current.response?.pricing?.summaries[0]).toMatchObject({
        provider: "openai",
        threadId: "thread-1",
        totalCostMicros: 7_250,
        usageLineCount: 1,
      });
    });
    expect(readThread).toHaveBeenCalledTimes(1);
  });

  it("finalizes active-turn usage from cumulative token deltas", async () => {
    let agentEventHandler: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      result.current.setActiveTurnId("turn-1");
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            tokenUsage: {
              last_token_usage: {
                input_tokens: 1_000,
                cached_input_tokens: 100,
                output_tokens: 20,
                reasoning_output_tokens: 5,
                total_tokens: 1_025,
              },
              total_token_usage: {
                input_tokens: 1_000,
                cached_input_tokens: 100,
                output_tokens: 20,
                reasoning_output_tokens: 5,
                total_tokens: 1_025,
              },
            },
          },
        },
      });
    });

    expect(result.current.entries).toEqual([]);
    expect(result.current.runningTurnUsageText).toBe(
      "Usage so far: 900 uncached in · 100 cached · 20 out (5 reasoning)"
    );

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            tokenUsage: {
              last_token_usage: {
                input_tokens: 2_000,
                cached_input_tokens: 1_800,
                output_tokens: 30,
                reasoning_output_tokens: 10,
                total_tokens: 2_040,
              },
              total_token_usage: {
                input_tokens: 3_000,
                cached_input_tokens: 1_900,
                output_tokens: 50,
                reasoning_output_tokens: 15,
                total_tokens: 3_065,
              },
            },
          },
        },
      });
    });

    expect(result.current.entries).toEqual([]);
    expect(result.current.runningTurnUsageText).toBe(
      "Usage so far: 1,100 uncached in · 1,900 cached · 50 out (15 reasoning)"
    );

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              id: "turn-1",
              status: "completed",
              output: [{ type: "text", text: "Done." }],
            },
          },
        },
      });
    });

    expect(transcriptLabels(result.current.entries)).toEqual([
      "message:Done.",
      "activity:Turn usage: 1,100 uncached in · 1,900 cached · 50 out (15 reasoning)",
    ]);
    expect(result.current.runningTurnUsageText).toBeUndefined();
    expect(result.current.entries.at(-1)).toMatchObject({
      id: "live-turn-usage-turn-1",
      turn: {
        id: "turn-1",
        status: "completed",
      },
    });

    act(() => {
      result.current.setActiveTurnId("turn-2");
    });
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            tokenUsage: {
              last_token_usage: {
                input_tokens: 2_000,
                cached_input_tokens: 1_800,
                output_tokens: 30,
                reasoning_output_tokens: 10,
                total_tokens: 2_040,
              },
            },
          },
        },
      });
    });

    expect(transcriptLabels(result.current.entries)).toEqual([
      "message:Done.",
      "activity:Turn usage: 1,100 uncached in · 1,900 cached · 50 out (15 reasoning)",
    ]);
    expect(result.current.runningTurnUsageText).toBeUndefined();
  });

  it("consolidates trailing request usage into one authoritative turn-end row", async () => {
    let agentEventHandler: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        pricing: {
          lines: [],
          summaries: [],
        },
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: {
          ...buildThread({ id: "thread-1", updatedAt: 1_000 }),
          model: "gpt-5.6-sol",
        },
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      result.current.setActiveTurnId("turn-1");
    });
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            tokenUsage: {
              last_token_usage: {
                input_tokens: 25_027_409,
                cached_input_tokens: 24_434_560,
                output_tokens: 66_248,
                reasoning_output_tokens: 23_974,
                total_tokens: 25_117_631,
              },
              total_token_usage: {
                input_tokens: 25_027_409,
                cached_input_tokens: 24_434_560,
                output_tokens: 66_248,
                reasoning_output_tokens: 23_974,
                total_tokens: 25_117_631,
              },
            },
          },
        },
      });
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              id: "turn-1",
              status: "completed",
              startedAt: 1_000,
              completedAt: 1_800_000_004_000,
              output: [{ type: "text", text: "Done." }],
            },
          },
        },
      });
    });
    act(() => {
      result.current.upsertLiveTranscriptEntry({
        type: "activity",
        id: "late-final-checks",
        createdAt: 3_500,
        summary: "Ran final checks",
        status: "completed",
        details: [],
        turn: {
          id: "turn-1",
          status: "completed",
          startedAt: 1_000,
          completedAt: 1_800_000_004_000,
        },
      });
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            tokenUsage: {
              last_token_usage: {
                input_tokens: 112_017,
                cached_input_tokens: 111_232,
                output_tokens: 319,
                reasoning_output_tokens: 90,
                total_tokens: 112_426,
              },
            },
          },
        },
      });
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            tokenUsage: {
              last_token_usage: {
                input_tokens: 112_017,
                cached_input_tokens: 111_232,
                output_tokens: 319,
                reasoning_output_tokens: 90,
                total_tokens: 112_426,
              },
            },
          },
        },
      });
    });

    expect(transcriptLabels(result.current.entries)).toEqual([
      "activity:Ran final checks",
      "message:Done.",
      "activity:Turn usage: 593,634 uncached in · 24,545,792 cached · 66,567 out (24,064 reasoning) · $14.01 list price",
    ]);
    expect(result.current.entries.at(-1)).toMatchObject({
      id: "live-turn-usage-turn-1",
      createdAt: 1_800_000_004_000,
      turn: {
        id: "turn-1",
        status: "completed",
        completedAt: 1_800_000_004_000,
      },
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/pricing/updated",
          params: {
            threadId: "thread-1",
            pricing: {
              lines: [{
                ...authoritativeTurnUsageLine(),
                completedAt: 1_800_000_004_000,
              }],
              summaries: [],
            },
          },
        },
      });
    });

    expect(transcriptLabels(result.current.entries)).toEqual([
      "activity:Ran final checks",
      "message:Done.",
      "activity:Turn usage: 593,634 uncached in · 24,545,792 cached · 66,567 out (24,064 reasoning) · $14.01 list price",
    ]);
    expect(result.current.entries.at(-1)).toMatchObject({
      id: "live-turn-usage-turn-1",
      createdAt: 1_800_000_004_000,
      turn: {
        id: "turn-1",
        status: "completed",
        completedAt: 1_800_000_004_000,
      },
      usageLine: {
        usageLineId: "codex:thread-1:turn-1:live-token-usage",
        totalCostMicros: 14_005_473,
      },
    });
    const usageEntry = result.current.entries.at(-1);
    expect(usageEntry?.type === "activity" ? usageEntry.details : []).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label:
            "Input: 25,139,426 tokens (593,634 uncached, 24,545,792 cached)",
        }),
        expect.objectContaining({
          label: "Output: 66,567 tokens, including 24,064 reasoning",
        }),
        expect.objectContaining({
          label: expect.stringContaining("Cost: $14.01 list price"),
        }),
      ]),
    );
  });

  it("reconciles hydrated usage snapshots at the completed turn boundary", async () => {
    const turn = {
      id: "turn-1",
      status: "completed" as const,
      startedAt: 1_000,
      completedAt: 4_000,
    };
    const response = readThreadResponse({
      entries: [
        {
          type: "activity",
          id: "live-token-usage-turn-1",
          createdAt: 1_000,
          summary:
            "Latest request usage: 785 uncached in · 111,232 cached · 319 out (90 reasoning) · $0.056 list price",
          status: "completed",
          details: [],
          turn,
        },
        {
          type: "activity",
          id: "late-final-checks",
          createdAt: 3_500,
          summary: "Ran final checks",
          status: "completed",
          details: [],
          turn,
        },
        {
          type: "message",
          id: "assistant-turn-1",
          role: "assistant",
          phase: "final",
          text: "Done.",
          createdAt: 4_000,
          turn,
        },
        {
          type: "activity",
          id: "live-turn-usage-turn-1",
          createdAt: 3_900,
          summary:
            "Turn usage: 592,849 uncached in · 24,434,560 cached · 66,248 out (23,974 reasoning) · $13.95 list price",
          status: "completed",
          details: [],
          turn,
        },
      ],
      hasPreviousPage: false,
    });
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread: async () => ({
        ...response,
        pricing: {
          lines: [authoritativeTurnUsageLine()],
          summaries: [],
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    expect(transcriptLabels(result.current.entries)).toEqual([
      "activity:Ran final checks",
      "message:Done.",
      "activity:Turn usage: 593,634 uncached in · 24,545,792 cached · 66,567 out (24,064 reasoning) · $14.01 list price",
    ]);
    expect(result.current.entries.at(-1)).toMatchObject({
      id: "live-turn-usage-turn-1",
      createdAt: 4_000,
      usageLine: {
        usageLineId: "codex:thread-1:turn-1:live-token-usage",
      },
    });
  });

  it("reconciles completed usage inside an older history page", async () => {
    const turn = {
      id: "turn-1",
      status: "completed" as const,
      startedAt: 1_000,
      completedAt: 4_000,
    };
    const initialTail = readThreadResponse({
      entries: [messageEntry({
        id: "newer-message",
        role: "user",
        text: "Next prompt",
        createdAt: 5_000,
      })],
      hasPreviousPage: true,
      previousCursor: "newer-message",
    });
    const olderPage = {
      ...readThreadResponse({
        entries: [
          {
            type: "activity" as const,
            id: "late-final-checks",
            createdAt: 3_500,
            summary: "Ran final checks",
            status: "completed" as const,
            details: [],
            turn,
          },
          {
            type: "message" as const,
            id: "assistant-turn-1",
            role: "assistant" as const,
            phase: "final" as const,
            text: "Done.",
            createdAt: 4_000,
            turn,
          },
          {
            type: "activity" as const,
            id: "live-turn-usage-turn-1",
            createdAt: 3_900,
            summary:
              "Turn usage: 592,849 uncached in · 24,434,560 cached · 66,248 out (23,974 reasoning) · $13.95 list price",
            status: "completed" as const,
            details: [],
            turn,
          },
          {
            type: "activity" as const,
            id: "live-token-usage-turn-1",
            createdAt: 3_950,
            summary:
              "Latest request usage: 785 uncached in · 111,232 cached · 319 out (90 reasoning) · $0.056 list price",
            status: "completed" as const,
            details: [],
            turn,
          },
        ],
        hasPreviousPage: false,
      }),
      pricing: {
        lines: [authoritativeTurnUsageLine()],
        summaries: [],
      },
    };
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(initialTail)
      .mockResolvedValueOnce(olderPage);
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);
    await act(async () => {
      await result.current.loadOlder();
    });

    expect(transcriptLabels(result.current.entries)).toEqual([
      "activity:Ran final checks",
      "message:Done.",
      "activity:Turn usage: 593,634 uncached in · 24,545,792 cached · 66,567 out (24,064 reasoning) · $14.01 list price",
      "message:Next prompt",
    ]);
    expect(result.current.entries[2]).toMatchObject({
      id: "live-turn-usage-turn-1",
      createdAt: 4_000,
    });
  });

  it("prices finalized active-turn usage from the token usage notification model", async () => {
    let agentEventHandler: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      result.current.setActiveTurnId("turn-1");
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            model: "gpt-5.4",
            tokenUsage: {
              last_token_usage: {
                input_tokens: 1_217_026,
                cached_input_tokens: 1_120_384,
                output_tokens: 3_721,
                reasoning_output_tokens: 1_130,
              },
              total_token_usage: {
                input_tokens: 1_217_026,
                cached_input_tokens: 1_120_384,
                output_tokens: 3_721,
                reasoning_output_tokens: 1_130,
              },
            },
          },
        },
      });
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              id: "turn-1",
              status: "completed",
              output: [{ type: "text", text: "Done." }],
            },
          },
        },
      });
    });

    expect(transcriptLabels(result.current.entries)).toEqual([
      "message:Done.",
      "activity:Turn usage: 96,642 uncached in · 1,120,384 cached · 3,721 out (1,130 reasoning) · $0.60 list price",
    ]);
  });

  it("keeps aggregate turn usage when hydration includes per-request usage", async () => {
    let agentEventHandler: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
    let readCount = 0;
    const readThread = vi.fn(async ({ backend, threadId }) => {
      readCount += 1;
      const hydratedCompletedTurn = readCount > 1;
      return {
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: hydratedCompletedTurn
            ? [
                {
                  type: "message" as const,
                  id: "assistant-turn-1",
                  role: "assistant" as const,
                  phase: "final" as const,
                  text: "Done.",
                  createdAt: 10_000,
                  turn: {
                    id: "turn-1",
                    status: "completed" as const,
                  },
                },
                {
                  type: "activity" as const,
                  id: "command-turn-1",
                  summary: "Ran shell command",
                  status: "completed" as const,
                  createdAt: 10_001,
                  turn: {
                    id: "turn-1",
                    status: "completed" as const,
                  },
                  details: [
                    {
                      id: "command-turn-1-detail",
                      kind: "read" as const,
                      label: "npm test",
                      status: "completed" as const,
                    },
                  ],
                },
                {
                  type: "activity" as const,
                  id: "live-token-usage-turn-1",
                  summary: "Latest request usage: 200 uncached in · 1,800 cached · 30 out (10 reasoning)",
                  status: "completed" as const,
                  createdAt: 10_002,
                  turn: {
                    id: "turn-1",
                    status: "completed" as const,
                  },
                  details: [
                    {
                      id: "live-token-usage-turn-1-input",
                      kind: "read" as const,
                      label: "Input: 2,000 tokens (200 uncached, 1,800 cached)",
                      status: "completed" as const,
                    },
                    {
                      id: "live-token-usage-turn-1-output",
                      kind: "read" as const,
                      label: "Output: 30 tokens, including 10 reasoning",
                      status: "completed" as const,
                    },
                  ],
                },
              ]
            : [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      };
    });
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread,
    };

    const { result, rerender } = renderHook(
      ({ thread }) =>
        useThreadSessionState({
          desktopApi,
          thread,
        }),
      {
        initialProps: {
          thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
        },
      }
    );

    await waitForThreadHydration(result);

    act(() => {
      result.current.setActiveTurnId("turn-1");
    });
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            tokenUsage: {
              last_token_usage: {
                input_tokens: 1_000,
                cached_input_tokens: 100,
                output_tokens: 20,
                reasoning_output_tokens: 5,
                total_tokens: 1_025,
              },
              total_token_usage: {
                input_tokens: 1_000,
                cached_input_tokens: 100,
                output_tokens: 20,
                reasoning_output_tokens: 5,
                total_tokens: 1_025,
              },
            },
          },
        },
      });
    });
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            tokenUsage: {
              last_token_usage: {
                input_tokens: 2_000,
                cached_input_tokens: 1_800,
                output_tokens: 30,
                reasoning_output_tokens: 10,
                total_tokens: 2_040,
              },
              total_token_usage: {
                input_tokens: 3_000,
                cached_input_tokens: 1_900,
                output_tokens: 50,
                reasoning_output_tokens: 15,
                total_tokens: 3_065,
              },
            },
          },
        },
      });
    });
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              id: "turn-1",
              status: "completed",
              output: [{ type: "text", text: "Done." }],
            },
          },
        },
      });
    });

    rerender({ thread: buildThread({ id: "thread-1", updatedAt: 2_000 }) });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(transcriptLabels(result.current.entries)).toEqual([
        "message:Done.",
        "activity:Ran shell command",
        "activity:Turn usage: 1,100 uncached in · 1,900 cached · 50 out (15 reasoning)",
      ]);
    });
  });

  it("does not rewrite completed turn usage from later same-id updates", async () => {
    let agentEventHandler: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
    let readCount = 0;
    const readThread = vi.fn(async ({ backend, threadId }) => {
      readCount += 1;
      return {
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries:
            readCount > 1
              ? [
                  {
                    type: "activity" as const,
                    id: "live-token-usage-turn-1",
                    summary:
                      "Latest request usage: 1,715 uncached in · 18,285 cached · 90 out (30 reasoning)",
                    status: "completed" as const,
                    createdAt: 20_000,
                    turn: {
                      id: "turn-1",
                      status: "completed" as const,
                    },
                    details: [
                      {
                        id: "live-token-usage-turn-1-input",
                        kind: "read" as const,
                        label: "Input: 20,000 tokens (1,715 uncached, 18,285 cached)",
                        status: "completed" as const,
                      },
                    ],
                  },
                ]
              : [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      };
    });
    const persistThreadUsageActivity = vi.fn(async ({ backend, threadId, activity }) => ({
      backend,
      threadId,
      activityId: activity.id,
      persisted: true,
    }));
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      persistThreadUsageActivity,
      readThread,
    };

    const { result, rerender } = renderHook(
      ({ thread }) =>
        useThreadSessionState({
          desktopApi,
          thread,
        }),
      {
        initialProps: {
          thread: { ...buildThread({ id: "thread-1", updatedAt: 1_000 }), model: "gpt-5.5" },
        },
      }
    );

    await waitForThreadHydration(result);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            tokenUsage: {
              last_token_usage: {
                input_tokens: 43_000,
                cached_input_tokens: 20_000,
                output_tokens: 900,
                reasoning_output_tokens: 450,
                total_tokens: 44_350,
              },
            },
          },
        },
      });
    });

    const originalSummary = result.current.entries[0]?.type === "activity"
      ? result.current.entries[0].summary
      : undefined;
    expect(originalSummary).toContain("23,000 uncached in");
    expect(originalSummary).toContain("20,000 cached");

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            tokenUsage: {
              last_token_usage: {
                input_tokens: 20_000,
                cached_input_tokens: 18_285,
                output_tokens: 90,
                reasoning_output_tokens: 30,
                total_tokens: 20_120,
              },
            },
          },
        },
      });
    });

    expect(transcriptLabels(result.current.entries)).toEqual([
      `activity:${originalSummary}`,
    ]);

    rerender({
      thread: { ...buildThread({ id: "thread-1", updatedAt: 2_000 }), model: "gpt-5.5" },
    });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(transcriptLabels(result.current.entries)).toEqual([
        `activity:${originalSummary}`,
      ]);
    });
    expect(persistThreadUsageActivity).not.toHaveBeenCalled();
  });

  it("does not persist pending usage for an unrelated delayed completion", async () => {
    let agentEventHandler: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
    const persistThreadUsageActivity = vi.fn(async ({ backend, threadId, activity }) => ({
      backend,
      threadId,
      activityId: activity.id,
      persisted: true,
    }));
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      persistThreadUsageActivity,
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      result.current.setActiveTurnId("turn-2");
    });
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-2",
            tokenUsage: {
              last_token_usage: {
                input_tokens: 1_200,
                cached_input_tokens: 200,
                output_tokens: 50,
                total_tokens: 1_250,
              },
              total_token_usage: {
                input_tokens: 1_200,
                cached_input_tokens: 200,
                output_tokens: 50,
                total_tokens: 1_250,
              },
            },
          },
        },
      });
    });
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              id: "turn-1",
              status: "completed",
              output: [{ type: "text", text: "Older turn done." }],
            },
          },
        },
      });
    });

    expect(persistThreadUsageActivity).not.toHaveBeenCalled();
    expect(result.current.runningTurnUsageText).toBe(
      "Usage so far: 1,000 uncached in · 200 cached · 50 out",
    );
  });

  it("uses known turn timing for older turn usage while a newer turn is active", async () => {
    let agentEventHandler: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
    const persistThreadUsageActivity = vi.fn(async ({ backend, threadId, activity }) => ({
      backend,
      threadId,
      activityId: activity.id,
      persisted: true,
    }));
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      persistThreadUsageActivity,
      readThread: vi.fn(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [
            {
              type: "message" as const,
              id: "assistant-turn-old",
              role: "assistant" as const,
              phase: "final" as const,
              text: "Older assistant answer.",
              createdAt: 1_781_630_430_000,
              turn: {
                id: "turn-old",
                status: "completed" as const,
                startedAt: 1_781_630_372_000,
                completedAt: 1_781_630_444_000,
                durationMs: 10_000,
              },
            },
            {
              type: "activity" as const,
              id: "live-turn-usage-turn-old",
              createdAt: 1_781_630_444_000,
              details: [],
              status: "completed" as const,
              summary: "Turn usage: 9,000 uncached in · 1,000 cached · 100 out",
              turn: {
                id: "turn-old",
                status: "completed" as const,
                startedAt: 1_781_630_372_000,
                completedAt: 1_781_630_444_000,
                durationMs: 10_000,
              },
            },
          ],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      result.current.setActiveTurnId("turn-new");
    });
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-old",
            tokenUsage: {
              last_token_usage: {
                input_tokens: 10_000,
                cached_input_tokens: 9_000,
                output_tokens: 100,
                reasoning_output_tokens: 20,
                total_tokens: 10_120,
              },
              total_token_usage: {
                input_tokens: 200_000,
                cached_input_tokens: 180_000,
                output_tokens: 1_000,
                reasoning_output_tokens: 200,
                total_tokens: 201_200,
              },
              model_context_window: 258_400,
            },
          },
        },
      });
    });

    expect(persistThreadUsageActivity).toHaveBeenCalledTimes(1);
    expect(persistThreadUsageActivity).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      activity: expect.objectContaining({
        id: "live-turn-usage-turn-old",
        createdAt: 1_781_630_444_000,
        turn: expect.objectContaining({
          id: "turn-old",
          status: "completed",
          startedAt: 1_781_630_372_000,
          completedAt: 1_781_630_444_000,
          durationMs: 10_000,
        }),
      }),
    });
    expect(transcriptLabels(result.current.entries)).toEqual([
      "message:Older assistant answer.",
      "activity:Turn usage: 1,000 uncached in · 9,000 cached · 100 out (20 reasoning)",
    ]);
    expect(result.current.runningTurnUsageText).toBeUndefined();
    expect(result.current.contextWindow).toMatchObject({
      cachedInputTokens: 9_000,
      cumulativeCachedInputTokens: 180_000,
      cumulativeInputTokens: 200_000,
      cumulativeOutputTokens: 1_000,
      cumulativeReasoningOutputTokens: 200,
      inputTokens: 10_000,
      modelContextWindow: 258_400,
      outputTokens: 100,
      totalTokens: 10_120,
    });
  });

  it("keeps a completed turn's live work and usage inside that turn when later turns follow", async () => {
    // Codex stamps a turn's final message with its completion time truncated
    // to the second (10:30:00.000), while the renderer stamps live rows with
    // the millisecond it received them. A tool row received at 10:30:00.400
    // therefore reads as later than the turn's own final message. It once
    // fell through to "append at the end of the transcript", and the turn
    // total followed it, below every later turn.
    const turnT = {
      id: "turn-t",
      status: "completed" as const,
      startedAt: 1_792_852_051_000,
      completedAt: 1_792_852_200_000,
      durationMs: 148_524,
    };
    const turnV = {
      id: "turn-v",
      status: "completed" as const,
      startedAt: 1_792_853_600_000,
      completedAt: 1_792_853_760_000,
      durationMs: 160_000,
    };
    const desktopApi: DesktopApi = {
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [
            { type: "message", id: "t-user", role: "user", text: "Authorize one packet", createdAt: turnT.startedAt, turn: turnT },
            { type: "activity", id: "activity-exec-t", summary: "Ran 6 commands", status: "completed", details: [], turn: turnT },
            { type: "message", id: "t-final", role: "assistant", phase: "final", text: "The probe is running.", createdAt: turnT.completedAt, turn: turnT },
            { type: "message", id: "v-user", role: "user", text: "Monitor finished", createdAt: turnV.startedAt, turn: turnV },
            { type: "activity", id: "activity-exec-v", summary: "Ran 2 commands", status: "completed", details: [], turn: turnV },
            { type: "message", id: "v-final", role: "assistant", phase: "final", text: "The serial packet is running.", createdAt: turnV.completedAt, turn: turnV },
            { type: "activity", id: "live-turn-usage-turn-v", summary: "Turn usage: 13,687 uncached in", status: "completed", details: [], createdAt: turnV.completedAt, turn: turnV },
          ],
          messages: [],
          pagination: { supportsPagination: true, hasPreviousPage: true },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );
    await waitForThreadHydration(result);

    act(() => {
      result.current.upsertLiveTranscriptEntry({
        type: "activity",
        id: "live-protocol-t",
        summary: "Used 2 tools",
        status: "completed",
        details: [],
        createdAt: turnT.completedAt + 400,
        turn: turnT,
      });
      result.current.upsertLiveTranscriptEntry({
        type: "activity",
        id: "live-turn-usage-turn-t",
        summary: "Turn usage: 26,512 uncached in",
        status: "completed",
        details: [],
        createdAt: turnT.completedAt,
        turn: turnT,
      });
    });

    // Both rows belong to turn T: the work before T's answer, the total
    // after it, and nothing of T below turn V.
    expect(result.current.entries.map((entry) => entry.id)).toEqual([
      "t-user",
      "activity-exec-t",
      "live-protocol-t",
      "t-final",
      "live-turn-usage-turn-t",
      "v-user",
      "activity-exec-v",
      "v-final",
      "live-turn-usage-turn-v",
    ]);
  });

  describe("turn usage anchoring", () => {
    // The clocks these rows really carry. Codex stamps the user message with
    // the turn start and the final reply with the turn completion truncated
    // to the second; commentary and tool rows carry no time; the renderer
    // stamps live rows and the turn total with the millisecond it saw them.
    // Usage that arrives before the final reply therefore reads as older than
    // that reply, and a live row received after it reads as newer than both.
    const turnT = {
      id: "turn-t",
      status: "completed" as const,
      startedAt: 1_792_852_051_000,
      completedAt: 1_792_852_200_000,
      durationMs: 149_000,
    };
    const turnV = {
      id: "turn-v",
      status: "completed" as const,
      startedAt: 1_792_853_600_000,
      completedAt: 1_792_853_760_000,
      durationMs: 160_000,
    };
    const turnW = {
      id: "turn-w",
      status: "completed" as const,
      startedAt: 1_792_854_000_000,
      completedAt: 1_792_854_090_000,
      durationMs: 90_000,
    };

    function usageRow(
      turn: AppServerThreadTurnMetadata,
      createdAt: number,
    ): AppServerThreadActivityEntry {
      return {
        type: "activity",
        id: `live-turn-usage-${turn.id}`,
        summary: `Turn usage: ${turn.id} 26,512 uncached in`,
        status: "completed",
        details: [],
        createdAt,
        turn,
      };
    }

    function turnEntries(
      turn: AppServerThreadTurnMetadata,
      label: string,
      usageCreatedAt?: number,
    ): AppServerThreadEntry[] {
      return [
        { type: "message", id: `${label}-user`, role: "user", text: `${label} prompt`, createdAt: turn.startedAt, turn },
        { type: "message", id: `${label}-commentary`, role: "assistant", phase: "commentary", text: `${label} commentary`, turn },
        { type: "activity", id: `activity-exec-${label}`, summary: `Ran ${label} commands`, status: "completed", details: [], turn },
        { type: "message", id: `${label}-final`, role: "assistant", phase: "final", text: `${label} answer`, createdAt: turn.completedAt, turn },
        ...(usageCreatedAt === undefined ? [] : [usageRow(turn, usageCreatedAt)]),
      ];
    }

    function entryIds(entries: AppServerThreadEntry[]): string[] {
      return entries.map((entry) => entry.id);
    }

    it("keeps a live turn's total below its own late rows through completion and two re-reads", async () => {
      let now = turnT.startedAt;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      let agentEventHandler:
        | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
        | undefined;
      let readCount = 0;
      const readThread = vi.fn(async () => {
        readCount += 1;
        return readThreadResponse({
          entries: readCount === 1
            ? [{
                type: "message" as const,
                id: "t-user",
                role: "user" as const,
                text: "t prompt",
                createdAt: turnT.startedAt,
                turn: { id: turnT.id, status: "in_progress" as const, startedAt: turnT.startedAt },
              }]
            // Main anchors the persisted total; a re-read carries the
            // renderer's receipt stamp for it, older than the final reply.
            : turnEntries(turnT, "t", turnT.completedAt - 600),
          hasPreviousPage: false,
        });
      });
      const desktopApi: DesktopApi = {
        onAgentEvent: (callback) => {
          agentEventHandler = callback;
          return () => undefined;
        },
        readThread,
      };
      const { result, rerender } = renderHook(
        ({ thread }) => useThreadSessionState({ desktopApi, thread }),
        { initialProps: { thread: buildThread({ id: "thread-1", updatedAt: 1_000 }) } },
      );
      await waitForThreadHydration(result);

      act(() => {
        result.current.setActiveTurnId(turnT.id);
      });
      now = turnT.completedAt - 600;
      act(() => {
        agentEventHandler?.({
          backend: "codex",
          notification: {
            method: "thread/tokenUsage/updated",
            params: {
              threadId: "thread-1",
              turnId: turnT.id,
              tokenUsage: {
                last_token_usage: {
                  input_tokens: 26_712,
                  cached_input_tokens: 200,
                  output_tokens: 50,
                },
                total_token_usage: {
                  input_tokens: 26_712,
                  cached_input_tokens: 200,
                  output_tokens: 50,
                },
              },
            },
          },
        });
      });
      now = turnT.completedAt + 250;
      act(() => {
        agentEventHandler?.({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-1",
              turnId: turnT.id,
              turn: {
                id: turnT.id,
                status: "completed",
                // Codex reports seconds.
                startedAt: turnT.startedAt / 1_000,
                completedAt: turnT.completedAt / 1_000,
                output: [{ type: "text", text: "t answer" }],
              },
            },
          },
        });
      });
      now = turnT.completedAt + 400;
      act(() => {
        result.current.upsertLiveTranscriptEntry({
          type: "activity",
          id: "live-protocol-t",
          summary: "Used 2 tools",
          status: "completed",
          details: [],
          createdAt: turnT.completedAt + 400,
          turn: turnT,
        });
      });

      const liveIds = entryIds(result.current.entries);
      expect(liveIds.at(-1)).toBe("live-turn-usage-turn-t");
      expect(liveIds.indexOf("live-turn-usage-turn-t")).toBeGreaterThan(
        liveIds.indexOf("live-protocol-t"),
      );
      expect(liveIds.indexOf("live-turn-usage-turn-t")).toBeGreaterThan(
        liveIds.indexOf("turn-t:assistant"),
      );
      // The late work row is the turn's work, so it reads above the answer.
      expect(liveIds.indexOf("live-protocol-t")).toBeLessThan(
        liveIds.indexOf("turn-t:assistant"),
      );

      for (const updatedAt of [2_000, 3_000]) {
        now += 1_000;
        rerender({ thread: buildThread({ id: "thread-1", updatedAt }) });
        await waitFor(() => {
          expect(readThread).toHaveBeenCalledTimes(updatedAt === 2_000 ? 2 : 3);
        });
        await waitFor(() => {
          expect(entryIds(result.current.entries)).toContain("t-final");
        });
        const ids = entryIds(result.current.entries);
        expect(ids.at(-1)).toBe("live-turn-usage-turn-t");
        expect(ids.filter((id) => id === "live-turn-usage-turn-t")).toHaveLength(1);
        expect(ids.indexOf("t-final")).toBeLessThan(ids.indexOf("live-turn-usage-turn-t"));
        expect(ids).toContain("live-protocol-t");
        expect(ids.indexOf("live-protocol-t")).toBeLessThan(ids.indexOf("t-final"));
        // The session's own response is what later merges start from.
        const responseIds = entryIds(result.current.response?.replay.entries ?? []);
        expect(responseIds.at(-1)).toBe("live-turn-usage-turn-t");
      }
    });

    it("keeps an older turn's total with that turn as the newest page advances past it", async () => {
      vi.spyOn(Date, "now").mockImplementation(() => turnW.completedAt + 5_000);
      const turnS = {
        id: "turn-s",
        status: "completed" as const,
        startedAt: 1_792_851_000_000,
        completedAt: 1_792_851_060_000,
        durationMs: 60_000,
      };
      // A remote viewer re-reads the owner's newest page as turns land. The
      // owner's page carries each turn's persisted total, stamped when the
      // owner's renderer minted it, before Codex wrote the final reply.
      const tPage = turnEntries(turnT, "t", turnT.completedAt - 600);
      const vPage = turnEntries(turnV, "v", turnV.completedAt - 400);
      const wPage = turnEntries(turnW, "w", turnW.completedAt - 400);
      const pages = [
        readThreadResponse({ entries: [...tPage, ...vPage], hasPreviousPage: true, previousCursor: "before-t" }),
        readThreadResponse({ entries: turnEntries(turnS, "s", turnS.completedAt - 500), hasPreviousPage: false }),
        // The page advances: T moves to its front, then off it.
        readThreadResponse({ entries: [...tPage, ...vPage, ...wPage], hasPreviousPage: true, previousCursor: "before-t" }),
        readThreadResponse({ entries: [...vPage, ...wPage], hasPreviousPage: true, previousCursor: "before-v" }),
      ];
      const readThread = vi.fn(async () => pages.shift()!);
      const desktopApi: DesktopApi = {
        onAgentEvent: () => () => undefined,
        readThread,
      };
      const { result, rerender } = renderHook(
        ({ thread }) => useThreadSessionState({ desktopApi, thread }),
        { initialProps: { thread: buildThread({ id: "thread-1", updatedAt: 1_000 }) } },
      );
      await waitForThreadHydration(result);
      await act(async () => {
        await result.current.loadOlder();
      });
      const sIds = ["s-user", "s-commentary", "activity-exec-s", "s-final", "live-turn-usage-turn-s"];
      const tIds = ["t-user", "t-commentary", "activity-exec-t", "t-final", "live-turn-usage-turn-t"];
      const vIds = ["v-user", "v-commentary", "activity-exec-v", "v-final", "live-turn-usage-turn-v"];
      const wIds = ["w-user", "w-commentary", "activity-exec-w", "w-final", "live-turn-usage-turn-w"];
      expect(entryIds(result.current.entries)).toEqual([...sIds, ...tIds, ...vIds]);

      // A late live row of T, received a few hundred milliseconds after T's
      // second-truncated completion, joins T's work.
      act(() => {
        result.current.upsertLiveTranscriptEntry({
          type: "activity",
          id: "live-protocol-t",
          summary: "Used 2 tools",
          status: "completed",
          details: [],
          createdAt: turnT.completedAt + 400,
          turn: turnT,
        });
      });
      const tWithLive = ["t-user", "t-commentary", "activity-exec-t", "live-protocol-t", "t-final", "live-turn-usage-turn-t"];
      expect(entryIds(result.current.entries)).toEqual([...sIds, ...tWithLive, ...vIds]);

      rerender({ thread: buildThread({ id: "thread-1", updatedAt: 2_000 }) });
      await waitFor(() => {
        expect(entryIds(result.current.entries)).toContain("w-final");
      });
      // The owner's page is authoritative for T now, so T's live copy retires.
      expect(entryIds(result.current.entries)).toEqual([...sIds, ...tIds, ...vIds, ...wIds]);

      rerender({ thread: buildThread({ id: "thread-1", updatedAt: 3_000 }) });
      await waitFor(() => {
        expect(readThread).toHaveBeenCalledTimes(4);
      });
      await waitFor(() => {
        expect(entryIds(result.current.entries).slice(-wIds.length)).toEqual(wIds);
      });
      const ids = entryIds(result.current.entries);
      // However much of T survives the page advance, its total follows T's
      // final reply and stays above the later turns.
      const tUsage = ids.indexOf("live-turn-usage-turn-t");
      expect(tUsage).toBe(ids.indexOf("t-final") + 1);
      expect(tUsage).toBeLessThan(ids.indexOf("v-user"));
      expect(ids.slice(tUsage + 1)).toEqual([...vIds, ...wIds]);
    });

    it("keeps a late final reply of an older turn, and that turn's total, above a later turn", async () => {
      vi.spyOn(Date, "now").mockImplementation(() => turnV.completedAt + 5_000);
      const readThread = vi.fn(async () => readThreadResponse({
        entries: [
          ...turnEntries(turnT, "t", turnT.completedAt - 600),
          ...turnEntries(turnV, "v", turnV.completedAt - 400),
        ],
        hasPreviousPage: false,
      }));
      const desktopApi: DesktopApi = {
        onAgentEvent: () => () => undefined,
        readThread,
      };
      const { result } = renderHook(() =>
        useThreadSessionState({
          desktopApi,
          thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
        })
      );
      await waitForThreadHydration(result);

      // A terminal row of T stamped a few hundred milliseconds after T's
      // second-truncated completion: newer than everything else in T.
      act(() => {
        result.current.upsertLiveTranscriptEntry({
          type: "message",
          id: "t-live-final",
          role: "assistant",
          phase: "final",
          text: "t follow-up answer",
          createdAt: turnT.completedAt + 400,
          turn: turnT,
        });
      });

      expect(entryIds(result.current.entries)).toEqual([
        "t-user", "t-commentary", "activity-exec-t", "t-final", "t-live-final", "live-turn-usage-turn-t",
        "v-user", "v-commentary", "activity-exec-v", "v-final", "live-turn-usage-turn-v",
      ]);
    });

    it("keeps an untimed retained row and its turn's total above a later turn after a lagging refresh", async () => {
      vi.spyOn(Date, "now").mockImplementation(() => turnV.completedAt + 5_000);
      const turnS = {
        id: "turn-s",
        status: "completed" as const,
        startedAt: 1_792_851_000_000,
        completedAt: 1_792_851_060_000,
        durationMs: 60_000,
      };
      // A row that carries neither a time nor its turn's start: the refresh
      // merge cannot place it by time.
      const lateNote: AppServerThreadEntry = {
        type: "message",
        id: "t-late-note",
        role: "assistant",
        phase: "commentary",
        text: "t late note",
        turn: { id: turnT.id },
      };
      const tPage = turnEntries(turnT, "t", turnT.completedAt - 600);
      const pages = [
        readThreadResponse({ entries: [...tPage, lateNote], hasPreviousPage: true, previousCursor: "before-t" }),
        readThreadResponse({ entries: turnEntries(turnS, "s", turnS.completedAt - 500), hasPreviousPage: false }),
        // A lagging refresh omits the note while V has landed.
        readThreadResponse({
          entries: [...tPage, ...turnEntries(turnV, "v", turnV.completedAt - 400)],
          hasPreviousPage: true,
          previousCursor: "before-t",
        }),
      ];
      const readThread = vi.fn(async () => pages.shift()!);
      const desktopApi: DesktopApi = {
        onAgentEvent: () => () => undefined,
        readThread,
      };
      const { result, rerender } = renderHook(
        ({ thread }) => useThreadSessionState({ desktopApi, thread }),
        { initialProps: { thread: buildThread({ id: "thread-1", updatedAt: 1_000 }) } },
      );
      await waitForThreadHydration(result);
      await act(async () => {
        await result.current.loadOlder();
      });

      rerender({ thread: buildThread({ id: "thread-1", updatedAt: 2_000 }) });
      await waitFor(() => {
        expect(entryIds(result.current.entries)).toContain("v-final");
      });
      expect(entryIds(result.current.entries)).toEqual([
        "s-user", "s-commentary", "activity-exec-s", "s-final", "live-turn-usage-turn-s",
        "t-user", "t-commentary", "activity-exec-t", "t-final", "t-late-note", "live-turn-usage-turn-t",
        "v-user", "v-commentary", "activity-exec-v", "v-final", "live-turn-usage-turn-v",
      ]);
    });

    it("places a late live row of a turn in older history above that turn's total, across a re-read", async () => {
      vi.spyOn(Date, "now").mockImplementation(() => turnV.completedAt + 5_000);
      const vPage = turnEntries(turnV, "v", turnV.completedAt - 400);
      const readThread = vi
        .fn()
        .mockResolvedValueOnce(readThreadResponse({ entries: vPage, hasPreviousPage: true, previousCursor: "before-v" }))
        // The older page carries T's persisted total, anchored by main but
        // stamped before T's final reply.
        .mockResolvedValueOnce(readThreadResponse({ entries: turnEntries(turnT, "t", turnT.completedAt - 600), hasPreviousPage: false }))
        .mockResolvedValueOnce(readThreadResponse({ entries: vPage, hasPreviousPage: true, previousCursor: "before-v" }));
      const desktopApi: DesktopApi = {
        onAgentEvent: () => () => undefined,
        readThread,
      };
      const { result, rerender } = renderHook(
        ({ thread }) => useThreadSessionState({ desktopApi, thread }),
        { initialProps: { thread: buildThread({ id: "thread-1", updatedAt: 1_000 }) } },
      );
      await waitForThreadHydration(result);
      await act(async () => {
        await result.current.loadOlder();
      });

      // Received a few hundred milliseconds after T's second-truncated
      // completion, so nothing in T reads as later than it.
      act(() => {
        result.current.upsertLiveTranscriptEntry({
          type: "activity",
          id: "live-protocol-t",
          summary: "Used 2 tools",
          status: "completed",
          details: [],
          createdAt: turnT.completedAt + 400,
          turn: turnT,
        });
      });
      // T's late work row goes above T's answer, not below it.
      const vIds = ["v-user", "v-commentary", "activity-exec-v", "v-final", "live-turn-usage-turn-v"];
      expect(entryIds(result.current.entries)).toEqual([
        "t-user", "t-commentary", "activity-exec-t", "live-protocol-t", "t-final", "live-turn-usage-turn-t",
        ...vIds,
      ]);

      // The re-read is authoritative for older turns and retires the live
      // copy; the page's own total stays after T's final reply.
      rerender({ thread: buildThread({ id: "thread-1", updatedAt: 2_000 }) });
      await waitFor(() => {
        expect(readThread).toHaveBeenCalledTimes(3);
      });
      await waitFor(() => {
        expect(entryIds(result.current.entries)).not.toContain("live-protocol-t");
      });
      expect(entryIds(result.current.entries)).toEqual([
        "t-user", "t-commentary", "activity-exec-t", "t-final", "live-turn-usage-turn-t",
        ...vIds,
      ]);
    });

    it("places a late live row with its turn when the loaded history page holds only that turn's total", async () => {
      vi.spyOn(Date, "now").mockImplementation(() => turnV.completedAt + 5_000);
      const vPage = turnEntries(turnV, "v", turnV.completedAt - 400);
      const readThread = vi
        .fn()
        .mockResolvedValueOnce(readThreadResponse({ entries: vPage, hasPreviousPage: true, previousCursor: "before-v" }))
        // A page split inside T: T's content is further back, unloaded.
        .mockResolvedValueOnce(readThreadResponse({
          entries: [usageRow(turnT, turnT.completedAt - 600)],
          hasPreviousPage: true,
          previousCursor: "inside-t",
        }));
      const desktopApi: DesktopApi = {
        onAgentEvent: () => () => undefined,
        readThread,
      };
      const { result } = renderHook(() =>
        useThreadSessionState({
          desktopApi,
          thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
        })
      );
      await waitForThreadHydration(result);
      await act(async () => {
        await result.current.loadOlder();
      });

      act(() => {
        result.current.upsertLiveTranscriptEntry({
          type: "activity",
          id: "live-protocol-t",
          summary: "Used 2 tools",
          status: "completed",
          details: [],
          createdAt: turnT.completedAt + 400,
          turn: turnT,
        });
      });
      expect(entryIds(result.current.entries)).toEqual([
        "live-protocol-t", "live-turn-usage-turn-t",
        "v-user", "v-commentary", "activity-exec-v", "v-final", "live-turn-usage-turn-v",
      ]);
    });

    it("places a live total for a turn in older history after that turn's final reply", async () => {
      vi.spyOn(Date, "now").mockImplementation(() => turnV.completedAt + 5_000);
      const readThread = vi
        .fn()
        .mockResolvedValueOnce(readThreadResponse({
          entries: turnEntries(turnV, "v", turnV.completedAt - 400),
          hasPreviousPage: true,
          previousCursor: "before-v",
        }))
        .mockResolvedValueOnce(readThreadResponse({
          entries: turnEntries(turnT, "t"),
          hasPreviousPage: false,
        }));
      const desktopApi: DesktopApi = {
        onAgentEvent: () => () => undefined,
        readThread,
      };
      const { result } = renderHook(() =>
        useThreadSessionState({
          desktopApi,
          thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
        })
      );
      await waitForThreadHydration(result);
      await act(async () => {
        await result.current.loadOlder();
      });

      // Usage arrived before T's final reply, so its stamp is older than it.
      act(() => {
        result.current.upsertLiveTranscriptEntry(usageRow(turnT, turnT.completedAt - 600));
      });
      expect(entryIds(result.current.entries)).toEqual([
        "t-user", "t-commentary", "activity-exec-t", "t-final", "live-turn-usage-turn-t",
        "v-user", "v-commentary", "activity-exec-v", "v-final", "live-turn-usage-turn-v",
      ]);
    });

    // Work below a turn's answer makes the answer read as an interim reply,
    // and the transcript folds it into the turn's "Worked for" group.
    it("keeps a finished newest turn's late work row above its answer, across a re-read", async () => {
      vi.spyOn(Date, "now").mockImplementation(() => turnT.completedAt + 5_000);
      const readThread = vi.fn(async () => readThreadResponse({
        entries: turnEntries(turnT, "t", turnT.completedAt - 600),
        hasPreviousPage: false,
      }));
      const desktopApi: DesktopApi = {
        onAgentEvent: () => () => undefined,
        readThread,
      };
      const { result, rerender } = renderHook(
        ({ thread }) => useThreadSessionState({ desktopApi, thread }),
        { initialProps: { thread: buildThread({ id: "thread-1", updatedAt: 1_000 }) } },
      );
      await waitForThreadHydration(result);

      // Deferred at turn/completed and stamped a few hundred milliseconds
      // after T's second-truncated completion: newer than T's answer.
      act(() => {
        result.current.upsertLiveTranscriptEntry({
          type: "activity",
          id: "live-protocol-t",
          summary: "Used 2 tools",
          status: "completed",
          details: [],
          createdAt: turnT.completedAt + 400,
          turn: turnT,
        });
      });
      const expected = [
        "t-user", "t-commentary", "activity-exec-t", "live-protocol-t", "t-final", "live-turn-usage-turn-t",
      ];
      expect(entryIds(result.current.entries)).toEqual(expected);

      rerender({ thread: buildThread({ id: "thread-1", updatedAt: 2_000 }) });
      await waitFor(() => {
        expect(readThread).toHaveBeenCalledTimes(2);
      });
      await waitFor(() => {
        expect(entryIds(result.current.entries)).toEqual(expected);
      });
    });

    it("keeps a finished turn's retained work row above its answer after a lagging refresh", async () => {
      vi.spyOn(Date, "now").mockImplementation(() => turnV.completedAt + 5_000);
      const turnS = {
        id: "turn-s",
        status: "completed" as const,
        startedAt: 1_792_851_000_000,
        completedAt: 1_792_851_060_000,
        durationMs: 60_000,
      };
      const tPage = turnEntries(turnT, "t", turnT.completedAt - 600);
      // An earlier read listed a work row of T below T's answer: one stamped
      // after T's second-truncated completion, one with no time at all.
      const timedLateRow: AppServerThreadEntry = {
        type: "activity",
        id: "activity-late-t",
        summary: "Used 2 tools",
        status: "completed",
        details: [],
        createdAt: turnT.completedAt + 400,
        turn: turnT,
      };
      const untimedLateRow: AppServerThreadEntry = {
        type: "activity",
        id: "activity-untimed-t",
        summary: "Ran 1 command",
        status: "completed",
        details: [],
        turn: { id: turnT.id },
      };
      const pages = [
        readThreadResponse({
          entries: [...tPage, timedLateRow, untimedLateRow],
          hasPreviousPage: true,
          previousCursor: "before-t",
        }),
        readThreadResponse({ entries: turnEntries(turnS, "s", turnS.completedAt - 500), hasPreviousPage: false }),
        // A lagging refresh omits both rows.
        readThreadResponse({ entries: tPage, hasPreviousPage: true, previousCursor: "before-t" }),
      ];
      const readThread = vi.fn(async () => pages.shift()!);
      const desktopApi: DesktopApi = {
        onAgentEvent: () => () => undefined,
        readThread,
      };
      const { result, rerender } = renderHook(
        ({ thread }) => useThreadSessionState({ desktopApi, thread }),
        { initialProps: { thread: buildThread({ id: "thread-1", updatedAt: 1_000 }) } },
      );
      await waitForThreadHydration(result);
      await act(async () => {
        await result.current.loadOlder();
      });

      rerender({ thread: buildThread({ id: "thread-1", updatedAt: 2_000 }) });
      await waitFor(() => {
        expect(readThread).toHaveBeenCalledTimes(3);
      });
      await waitFor(() => {
        expect(entryIds(result.current.entries)).toEqual([
          "s-user", "s-commentary", "activity-exec-s", "s-final", "live-turn-usage-turn-s",
          "t-user", "t-commentary", "activity-exec-t", "activity-late-t", "activity-untimed-t", "t-final",
          "live-turn-usage-turn-t",
        ]);
      });
    });

    it("leaves an agent's work below its reply while the turn runs", async () => {
      vi.spyOn(Date, "now").mockImplementation(() => turnT.startedAt + 60_000);
      const liveTurn = { id: turnT.id, status: "in_progress" as const, startedAt: turnT.startedAt };
      const readThread = vi.fn(async () => readThreadResponse({
        entries: [
          { type: "message", id: "t-user", role: "user", text: "t prompt", createdAt: turnT.startedAt, turn: liveTurn },
          // ACP agents tag every reply final.
          { type: "message", id: "t-reply", role: "assistant", phase: "final", text: "Starting the probe.", createdAt: turnT.startedAt + 30_000, turn: liveTurn },
        ],
        hasPreviousPage: false,
      }));
      const desktopApi: DesktopApi = {
        onAgentEvent: () => () => undefined,
        readThread,
      };
      const { result } = renderHook(() =>
        useThreadSessionState({
          desktopApi,
          thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
        })
      );
      await waitForThreadHydration(result);

      act(() => {
        result.current.upsertLiveTranscriptEntry({
          type: "activity",
          id: "live-protocol-t",
          summary: "Used 2 tools",
          status: "completed",
          details: [],
          createdAt: turnT.startedAt + 45_000,
          turn: liveTurn,
        });
      });
      expect(entryIds(result.current.entries)).toEqual(["t-user", "t-reply", "live-protocol-t"]);
    });
  });

  it("keeps completed token usage before the next turn user prompt during hydration", async () => {
    let now = 10_000;
    vi.spyOn(Date, "now").mockImplementation(() => now++);
    let agentEventHandler: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
    let readCount = 0;
    const readThread = vi.fn(async ({ backend, threadId }) => {
      readCount += 1;
      const secondHydration = readCount > 1;
      return {
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: secondHydration
            ? [
                {
                  type: "message" as const,
                  id: "assistant-turn-1",
                  role: "assistant" as const,
                  phase: "final" as const,
                  text: "Done.",
                  createdAt: 10_000,
                },
                {
                  type: "message" as const,
                  id: "user-turn-2",
                  role: "user" as const,
                  text: "Take another look",
                  createdAt: 20_000,
                },
              ]
            : [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      };
    });
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread,
    };

    const { result, rerender } = renderHook(
      ({ thread }) =>
        useThreadSessionState({
          desktopApi,
          thread,
        }),
      {
        initialProps: {
          thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
        },
      }
    );

    await waitForThreadHydration(result);

    act(() => {
      result.current.setActiveTurnId("turn-1");
    });
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            tokenUsage: {
              last_token_usage: {
                input_tokens: 1_200,
                cached_input_tokens: 200,
                output_tokens: 50,
              },
            },
          },
        },
      });
    });
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              id: "turn-1",
              status: "completed",
              output: [{ type: "text", text: "Done." }],
            },
          },
        },
      });
    });

    rerender({ thread: buildThread({ id: "thread-1", updatedAt: 2_000 }) });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(transcriptLabels(result.current.entries)).toEqual([
        "message:Done.",
        "activity:Latest request usage: 1,000 uncached in · 200 cached · 50 out",
        "message:Take another look",
      ]);
    });
  });

  it("derives the transcript thinking status from an active turn when status text is cleared", async () => {
    const desktopApi: DesktopApi = {
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      result.current.setPendingStatusText("Thinking");
      result.current.setActiveTurnId("turn-1");
      result.current.setPendingStatusText(undefined);
    });

    expect(result.current.activeTurnId).toBe("turn-1");
    expect(result.current.pendingStatusText).toBe("Thinking");
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBe(true);
  });

  it("keeps thinking visible when an idle status arrives before turn completion", async () => {
    const agentEventListeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => {
          agentEventListeners.delete(listener);
        };
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );
    await flushReactUpdates();

    await waitForThreadHydration(result);

    await act(async () => {
      result.current.setActiveTurnId("turn-1");
      result.current.setPendingStatusText("Thinking");
    });

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "thread/status/changed",
            params: {
              threadId: "thread-1",
              status: {
                type: "idle",
              },
            },
          },
        });
      }
    });

    expect(result.current.pendingStatusText).toBe("Thinking");
    expect(result.current.activeTurnId).toBe("turn-1");

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              turn: {
                id: "turn-1",
                status: "completed",
                output: [],
              },
            },
          },
        });
      }
    });

    expect(result.current.pendingStatusText).toBeUndefined();
    expect(result.current.activeTurnId).toBeUndefined();
    await flushReactUpdates();
  });

  it.each(["navigation", "in-flight read"])("does not revive a completed turn from stale %s activity", async (source) => {
    let agentEventHandler: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
    const activeResponse = readThreadResponse({
      entries: [{
        ...messageEntry({ id: "commentary-1", createdAt: 1_000, text: "Working." }),
        phase: "commentary",
        turn: { id: "turn-1", status: "in_progress" },
      }],
      hasPreviousPage: false,
      threadStatus: "active",
    });
    let resolveRead: ((response: AppServerReadThreadResponse) => void) | undefined;
    const readThread = vi.fn().mockResolvedValueOnce(activeResponse)
      .mockImplementation(() => new Promise<AppServerReadThreadResponse>((resolve) => {
        resolveRead = resolve;
      }));
    const desktopApi: DesktopApi = {
      readThread,
      onAgentEvent: (listener) => {
        agentEventHandler = listener;
        return () => undefined;
      },
    };
    const { result, rerender } = renderHook(
      ({ updatedAt }) => useThreadSessionState({
        desktopApi,
        thread: { ...buildThread({ id: "thread-1", updatedAt }), threadStatus: "active" },
      }),
      { initialProps: { updatedAt: 1_000 } },
    );
    await waitForThreadHydration(result);
    expect(result.current.activeTurnId).toBe("turn-1");

    let pendingRead: Promise<void> | undefined;
    if (source === "in-flight read") {
      act(() => { pendingRead = result.current.reload(); });
    }
    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              id: "turn-1", status: "completed",
              output: [{ type: "text", text: "Done." }],
            },
          },
        },
      });
    });
    expect(result.current.threadBusy).toBe(false);

    if (source === "navigation") {
      // An unrelated metadata refresh advances updatedAt but still carries
      // the pre-completion activity projection.
      rerender({ updatedAt: 2_000 });
    } else {
      await act(async () => {
        resolveRead?.(activeResponse);
        await pendingRead;
      });
    }
    expect(result.current.activeTurnId).toBeUndefined();
    expect(result.current.pendingStatusText).toBeUndefined();
    expect(result.current.threadBusy).toBe(false);
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();

    // A real new turn must still activate immediately.
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: "thread-1", turn: { id: "turn-2", status: "inProgress" } },
        },
      });
    });
    expect(result.current.activeTurnId).toBe("turn-2");
    expect(result.current.threadBusy).toBe(true);
  });

  it("rechecks a selected thinking thread when idle has no terminal event", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(readThreadResponse({
        entries: [],
        hasPreviousPage: false,
        threadStatus: "active",
      }))
      .mockResolvedValueOnce(readThreadResponse({
        entries: [],
        hasPreviousPage: false,
        threadStatus: "idle",
      }));
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: {
          ...buildThread({ id: "thread-1", updatedAt: 1_000 }),
          threadStatus: "active" as const,
        },
      })
    );

    await waitForThreadHydration(result);
    act(() => {
      result.current.setActiveTurnId("turn-1");
      result.current.setPendingStatusText("Thinking");
    });

    vi.useFakeTimers();
    try {
      act(() => {
        agentEventHandler?.({
          backend: "codex",
          notification: {
            method: "thread/status/changed",
            params: {
              threadId: "thread-1",
              status: { type: "idle" },
            },
          },
        });
      });

      expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBe(true);

      await act(async () => {
        vi.advanceTimersByTime(1_501);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(readThread).toHaveBeenCalledTimes(2);
      expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears renderer-owned thinking for an unfocused thread that remains idle", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    let threadOneReadCount = 0;
    const readThread = vi.fn(async ({ threadId }) => {
      const isDurableCompletion =
        threadId === "thread-1" && ++threadOneReadCount === 2;
      return readThreadResponse({
        entries: isDurableCompletion
          ? [
              {
                ...messageEntry({
                  createdAt: 3_000,
                  id: "assistant-final",
                  text: "Durable final response.",
                }),
                phase: "final" as const,
                turn: {
                  id: "turn-1",
                  status: "completed" as const,
                },
              },
            ]
          : [],
        hasPreviousPage: false,
        threadId,
        threadStatus: "idle",
      });
    });
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread,
    };
    const { result, rerender } = renderHook(
      ({ currentThread }) =>
        useThreadSessionState({
          desktopApi,
          thread: currentThread,
        }),
      {
        initialProps: {
          currentThread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
        },
      }
    );

    await waitForThreadHydration(result);
    act(() => {
      result.current.setActiveTurnId("turn-1");
      result.current.setPendingStatusText("Thinking");
    });
    rerender({
      currentThread: buildThread({ id: "thread-2", updatedAt: 2_000 }),
    });
    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });

    vi.useFakeTimers();
    try {
      act(() => {
        agentEventHandler?.({
          backend: "codex",
          notification: {
            method: "thread/status/changed",
            params: {
              threadId: "thread-1",
              status: { type: "idle" },
            },
          },
        });
      });

      expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBe(true);

      act(() => {
        vi.advanceTimersByTime(1_501);
      });

      expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();
      expect(readThread).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }

    rerender({
      currentThread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
    });
    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(3);
      expect(result.current.messages.map((message) => message.text)).toContain(
        "Durable final response."
      );
    });
  });

  it("clears unfocused thinking when an approval resolves after the idle deadline", () => {
    let listener: (event: AgentEvent) => void;
    const desktopApi: DesktopApi = {
      onAgentEvent(callback) {
        listener = callback;
        return () => undefined;
      },
    };
    const send = (notification: AgentEvent["notification"]) =>
      act(() => listener({ backend: "codex", notification }));
    const threadId = "background";
    const turnId = "turn-1";
    const requestId = "approval-1";
    const key = "codex:background";
    vi.useFakeTimers();
    try {
      const { result } = renderHook(() => useThreadSessionState({ desktopApi }));
      send({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
      send({ method: "thread/status/changed", params: { threadId, status: { type: "idle" } } });
      send({ method: "item/commandExecution/requestApproval", params: { threadId, turnId, itemId: "call-1", requestId } });
      act(() => { vi.advanceTimersByTime(1_501); });
      expect(result.current.approvalRequestThreadKeys[key]).toBe(true);
      expect(result.current.thinkingThreadKeys[key]).toBe(true);

      send({ method: "serverRequest/resolved", params: { threadId, requestId } });
      expect(result.current.approvalRequestThreadKeys[key]).toBeUndefined();
      act(() => { vi.advanceTimersByTime(1); });
      expect(result.current.thinkingThreadKeys[key]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a Codex safety hold for the running turn until model text streams", async () => {
    const agentEventListeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => {
          agentEventListeners.delete(listener);
        };
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };
    const emit = (notification: AppServerNotification) => {
      for (const listener of agentEventListeners) {
        listener({ backend: "codex", notification });
      }
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );
    await flushReactUpdates();
    await waitForThreadHydration(result);

    await act(async () => {
      emit({
        method: "turn/started",
        params: { threadId: "thread-1", turnId: "turn-1", turn: { id: "turn-1", status: "inProgress" } },
      });
      emit({
        method: "turn/safetyBuffering/updated",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          model: "gpt-6.2-sol",
          buffering: true,
          fasterModel: "gpt-6-luna",
        },
      });
    });
    expect(result.current.pendingStatusText).toBe("Safety review in progress");

    await act(async () => {
      emit({
        method: "item/agentMessage/delta",
        params: { threadId: "thread-1", turnId: "turn-1", itemId: "message-1", delta: "Done." },
      });
    });
    expect(result.current.pendingStatusText).not.toBe("Safety review in progress");
  });

  it("shows the owner's compaction activity and keeps its latest phase across thread switches", async () => {
    const agentEventListeners = new Set<Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]>();
    const compactingThread: NavigationThreadSummary = {
      ...buildThread({ id: "thread-1", updatedAt: 1_000 }),
      source: "acp:antigravity",
    };
    const otherThread = buildThread({ id: "thread-2", updatedAt: 1_000 });
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => { agentEventListeners.delete(listener); };
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      }),
    };
    const { result, rerender } = renderHook(
      ({ thread }) => useThreadSessionState({ desktopApi, thread }),
      { initialProps: { thread: compactingThread } },
    );
    await waitForThreadHydration(result);
    const emit = (notification: AgentEvent["notification"]) => {
      for (const listener of agentEventListeners) listener({ backend: "acp:antigravity", notification });
    };
    const turnId = "pending:thread-1:1";
    await act(async () => {
      emit({ method: "turn/started", params: { threadId: "thread-1", turnId, turn: { id: turnId } } });
    });
    expect(result.current.pendingStatusText).toBe("Thinking");
    await act(async () => {
      emit({ method: "thread/autoCompaction/updated", params: { threadId: "thread-1", phase: "compacting", turnId } });
    });
    expect(result.current.pendingStatusText).toBe("Compacting context");

    const nextTurnId = "pending:thread-1:2";
    await act(async () => {
      emit({ method: "turn/completed", params: { threadId: "thread-1", turnId, turn: { id: turnId, status: "completed", output: [] } } });
      emit({ method: "turn/started", params: { threadId: "thread-1", turnId: nextTurnId, turn: { id: nextTurnId } } });
    });
    // The owner can still be waiting for compaction evidence while this prompt runs.
    expect(result.current.pendingStatusText).toBe("Thinking");

    rerender({ thread: otherThread });
    await act(async () => {
      emit({ method: "turn/completed", params: { threadId: "thread-1", turnId: nextTurnId, turn: { id: nextTurnId, status: "completed", output: [] } } });
      emit({ method: "thread/autoCompaction/updated", params: { threadId: "thread-1", phase: "verifying" } });
    });
    expect(result.current.pendingStatusText).toBeUndefined();

    rerender({ thread: compactingThread });
    await waitForThreadHydration(result);
    expect(result.current.pendingStatusText).toBeUndefined();
    expect(result.current.autoCompaction?.phase).toBe("verifying");
  });

  it("shows a transcript status when context compaction starts", async () => {
    const agentEventListeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => {
          agentEventListeners.delete(listener);
        };
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );
    await flushReactUpdates();

    await waitForThreadHydration(result);

    await act(async () => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "item/started",
            params: {
              threadId: "thread-1",
              turnId: "compact-turn-1",
              item: {
                id: "compact-item-1",
                type: "contextCompaction",
              },
            },
          },
        });
      }
    });

    expect(result.current.pendingStatusText).toBe("Compacting context");
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBe(true);

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "thread/compacted",
            params: {
              threadId: "thread-1",
              itemId: "compact-item-1",
            },
          },
        });
      }
    });

    expect(result.current.pendingStatusText).toBeUndefined();
    expect(result.current.contextWindow).toBeUndefined();
    await flushReactUpdates();
  });

  it("tracks an unopened thread's command separately from the focused transcript", async () => {
    const agentEventListeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => {
          agentEventListeners.delete(listener);
        };
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    const commandItem = {
      id: "tool-2",
      type: "commandExecution",
      command: "pnpm test",
      status: "inProgress",
    };

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "item/started",
            params: {
              threadId: "thread-2",
              turnId: "turn-2",
              item: commandItem,
            },
          },
        });
      }
    });

    expect(result.current.entries).toEqual([]);
    expect(result.current.agentCommandThreadKeys["codex:thread-2"]).toBe(true);
  });

  it.each([false, true])("keeps live turn output for a cached thread (focused: %s)", async (focused) => {
    const agentEventListeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const readThread = vi.fn(
      async ({ threadId }: { threadId: string }) => ({
        ...readThreadResponse({
          threadId,
          entries: [messageEntry({
            id: `${threadId}-assistant`,
            text: `Hydrated transcript for ${threadId}.`,
            createdAt: 1_000,
          })],
          hasPreviousPage: false,
        }),
        backend: "claude" as const,
      }),
    );
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => {
          agentEventListeners.delete(listener);
        };
      },
      readThread,
    };

    const thread1: NavigationThreadSummary = { ...buildThread({ id: "thread-1", updatedAt: 1_000 }), source: "claude" };
    const thread2: NavigationThreadSummary = { ...buildThread({ id: "thread-2", updatedAt: 1_000 }), source: "claude" };
    const { result, rerender } = renderHook(
      ({ thread }) =>
        useThreadSessionState({
          desktopApi,
          thread,
        }),
      {
        initialProps: {
          thread: thread2,
        },
      },
    );

    await waitForThreadHydration(result, "thread-2");
    if (!focused) {
      rerender({ thread: thread1 });
      await waitForThreadHydration(result, "thread-1");
    }

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "claude",
          notification: {
            method: "turn/started",
            params: {
              threadId: "thread-2",
              turnId: "turn-2",
              turn: {
                id: "turn-2",
                status: "in_progress",
              },
            },
          },
        });
      }
    });

    expect(result.current.thinkingThreadKeys["claude:thread-2"]).toBe(true);

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "claude",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-2",
              turnId: "turn-2",
              turn: {
                id: "turn-2",
                status: "completed",
                output: [{ type: "text", text: "Live final answer." }],
              },
            },
          },
        });
      }
    });

    expect(result.current.thinkingThreadKeys["claude:thread-2"]).toBeUndefined();

    if (!focused) {
      rerender({ thread: thread2 });
    }

    await waitForThreadHydration(result, "thread-2");
    // The provider's completion event is the only source of this final answer.
    expect(transcriptLabels(result.current.entries)).toEqual([
      "message:Hydrated transcript for thread-2.",
      "message:Live final answer.",
    ]);
  });

  it("keeps non-focused rewind invalidations for cached threads", async () => {
    const agentEventListeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [
            {
              type: "message" as const,
              id: `${threadId}-assistant`,
              role: "assistant" as const,
              text: `Cached transcript for ${threadId}.`,
            },
          ],
          messages: [
            {
              id: `${threadId}-assistant`,
              role: "assistant" as const,
              text: `Cached transcript for ${threadId}.`,
            },
          ],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })
    );
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => {
          agentEventListeners.delete(listener);
        };
      },
      readThread,
    };

    const thread1 = buildThread({ id: "thread-1", updatedAt: 1_000 });
    const thread2 = buildThread({ id: "thread-2", updatedAt: 1_000 });
    const { result, rerender } = renderHook(
      ({ thread }) =>
        useThreadSessionState({
          desktopApi,
          thread,
        }),
      {
        initialProps: {
          thread: thread2,
        },
      }
    );

    await waitForThreadHydration(result, "thread-2");
    expect(readThread).toHaveBeenCalledTimes(1);

    rerender({ thread: thread1 });
    await waitForThreadHydration(result, "thread-1");
    expect(readThread).toHaveBeenCalledTimes(2);

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "thread/rewound",
            params: {
              threadId: "thread-2",
              targetPromptIndex: 0,
              updatedAt: 1_000,
            },
          },
        });
      }
    });

    rerender({ thread: thread2 });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(3);
    });
    await waitForThreadHydration(result, "thread-2");
  });

  it("keeps repeated live activity updates in a single transcript row", async () => {
    const agentEventListeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => {
          agentEventListeners.delete(listener);
        };
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    const event = {
      backend: "codex" as const,
      notification: {
        method: "item/started" as const,
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            id: "tool-1",
            type: "commandExecution",
            command: "pnpm test",
            status: "inProgress",
          },
        },
      },
    };

    act(() => {
      for (const listener of agentEventListeners) {
        listener(event);
      }
    });

    expect(transcriptLabels(result.current.entries)).toEqual(["activity:pnpm test"]);

    act(() => {
      for (const listener of agentEventListeners) {
        listener(event);
      }
    });

    expect(transcriptLabels(result.current.entries)).toEqual(["activity:pnpm test"]);
  });

  it("returns to thinking when context compaction completes and the turn continues", async () => {
    const agentEventListeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => {
          agentEventListeners.delete(listener);
        };
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "turn/started",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              turn: {
                id: "turn-1",
                status: "in_progress",
              },
            },
          },
        });
      }
    });

    expect(result.current.pendingStatusText).toBe("Thinking");
    expect(result.current.activeTurnId).toBe("turn-1");

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "item/started",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              item: {
                id: "compact-item-1",
                type: "contextCompaction",
              },
            },
          },
        });
      }
    });

    expect(result.current.pendingStatusText).toBe("Compacting context");
    expect(result.current.activeTurnId).toBe("turn-1");

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "item/completed",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              item: {
                id: "compact-item-1",
                type: "contextCompaction",
              },
            },
          },
        });
      }
    });

    expect(result.current.pendingStatusText).toBe("Thinking");
    expect(result.current.activeTurnId).toBe("turn-1");
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBe(true);
  });

  // An ACP read can carry a compaction row while it is still running. When
  // that compaction fails, no `thread/compacted` follows, so the item's
  // completion alone must clear the status, and the summary the read already
  // streamed stays on the row.
  it("settles a failed compaction a read already carried", async () => {
    const backend = "acp:fake";
    const rowId = "acp-compaction:thread-1:compact-1";
    let emit: (event: AgentEvent) => void = () => undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        emit = listener;
        return () => undefined;
      },
      readThread: async () => ({
        ...readThreadResponse({
          entries: [{
            type: "activity",
            id: rowId,
            summary: "Compacting context",
            status: "in_progress",
            turn: { id: "turn-1" },
            details: [{ id: `${rowId}:detail`, kind: "read", label: "Kept the open tasks", status: "in_progress" }],
          }],
          hasPreviousPage: false,
        }),
        backend,
      }),
    };
    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: { ...buildThread({ id: "thread-1", updatedAt: 1_000 }), source: backend },
      })
    );
    await waitForThreadHydration(result);
    const item = (method: "item/started" | "item/completed", fields: Record<string, unknown>) => {
      emit({
        backend,
        notification: {
          method,
          params: { threadId: "thread-1", turnId: "turn-1", item: { id: rowId, type: "contextCompaction", ...fields } },
        } as AgentEvent["notification"],
      });
    };

    act(() => {
      emit({
        backend,
        notification: {
          method: "turn/started",
          params: { threadId: "thread-1", turnId: "turn-1", turn: { id: "turn-1", status: "in_progress" } },
        },
      });
      item("item/started", { status: "in_progress", title: "Compacting context" });
    });
    expect(result.current.pendingStatusText).toBe("Compacting context");

    act(() => item("item/completed", { status: "failed", title: "Context compaction failed" }));

    const row = result.current.entries.find((entry) => entry.id === rowId);
    expect({
      status: result.current.pendingStatusText,
      row: row?.type === "activity"
        ? { summary: row.summary, status: row.status, label: row.details[0]?.label }
        : row,
    }).toEqual({
      status: "Thinking",
      row: { summary: "Context compaction failed", status: "failed", label: "Kept the open tasks" },
    });
  });

  it("shows a live compaction the owner would read as stopped as stopped", async () => {
    let emit: (event: AgentEvent) => void = () => undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        emit = listener;
        return () => undefined;
      },
      readThread: async () => readThreadResponse({ entries: [], hasPreviousPage: false }),
    };
    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );
    await waitForThreadHydration(result);

    act(() => {
      emit({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: "thread-1", turnId: "turn-1", turn: { id: "turn-1", status: "in_progress" } },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: { id: "compact-1", type: "contextCompaction", status: "interrupted" },
          },
        } as AgentEvent["notification"],
      });
    });

    // The Codex owner reads `interrupted` as a stopped compaction.
    const row = result.current.entries.find((entry) => entry.id === "context-compaction-compact-1");
    expect(row?.type === "activity" ? [row.summary, row.status] : row).toEqual([
      "Context compaction stopped",
      "cancelled",
    ]);
  });

  it("clears thinking state on a failed turn without stashing a transient error", async () => {
    const agentEventListeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => {
          agentEventListeners.delete(listener);
        };
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "turn/started",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              turn: {
                id: "turn-1",
                status: "in_progress",
              },
            },
          },
        });
      }
    });

    expect(result.current.pendingStatusText).toBe("Thinking");
    expect(result.current.activeTurnId).toBe("turn-1");

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "turn/failed",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              turn: {
                id: "turn-1",
                status: "failed",
                error: {
                  message: "Provider completed the turn without assistant text.",
                },
              },
            },
          },
        });
      }
    });

    expect(result.current.activeTurnId).toBeUndefined();
    expect(result.current.pendingStatusText).toBeUndefined();
    // The failure is no longer stashed in transient session.error — that
    // line flashed then got wiped by the next readThread reconciliation.
    // It's now surfaced durably via the overlay turnFailureLog (rendered as
    // a `turn-failed:` transcript entry) and a sticky toast, so this hook
    // intentionally leaves `error` unset on turn/failed.
    expect(result.current.error).toBeUndefined();
  });

  it("surfaces command execution approval requests from app-server events", async () => {
    const agentEventListeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => {
          agentEventListeners.delete(listener);
        };
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "item/commandExecution/requestApproval",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              itemId: "call-1",
              requestId: "approval-1",
              reason: "Network access is required.",
              command: "npm view dive",
            },
          },
        });
      }
    });

    expect(result.current.pendingStatusText).toBe("Waiting for approval");
    expect(result.current.approvalRequestThreadKeys).toEqual({
      "codex:thread-1": true,
    });
    expect(result.current.pendingRequest).toMatchObject({
      method: "item/commandExecution/requestApproval",
      params: {
        requestId: "approval-1",
        command: "npm view dive",
      },
    });
  });

  it("does not surface permissions approvals as command approval requests", async () => {
    const agentEventListeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => {
          agentEventListeners.delete(listener);
        };
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "item/permissions/requestApproval",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              itemId: "call-1",
              requestId: "approval-1",
              reason: "Additional permissions are required.",
              permissions: {
                type: "full-access",
              },
            },
          },
        });
      }
    });

    expect(result.current.pendingStatusText).toBeUndefined();
    expect(result.current.pendingRequest).toBeUndefined();
  });

  it("surfaces request_user_input as pending user input instead of approval", async () => {
    const agentEventListeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => {
          agentEventListeners.delete(listener);
        };
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "item/tool/requestUserInput",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              itemId: "input-1",
              requestId: "input-request-1",
              questions: [
                {
                  id: "approach",
                  header: "Approach",
                  question: "Which path should I take?",
                  isOther: false,
                  isSecret: false,
                  options: [
                    {
                      label: "Small patch (Recommended)",
                      description: "Keep this scoped.",
                    },
                    {
                      label: "Large refactor",
                      description: "Touch adjacent flows.",
                    },
                  ],
                },
              ],
            },
          },
        });
      }
    });

    expect(result.current.pendingStatusText).toBe("Waiting for input");
    expect(result.current.inputRequestThreadKeys).toEqual({
      "codex:thread-1": true,
    });
    expect(result.current.approvalRequestThreadKeys).toEqual({});
    expect(result.current.pendingRequest).toBeUndefined();
    expect(result.current.pendingUserInput).toMatchObject({
      method: "item/tool/requestUserInput",
      requestId: "input-request-1",
      questions: [
        {
          id: "approach",
          options: [
            {
              key: "A",
              label: "Small patch (Recommended)",
              recommended: true,
            },
            {
              key: "B",
              label: "Large refactor",
              recommended: false,
            },
          ],
        },
      ],
    });

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "serverRequest/resolved",
            params: {
              threadId: "thread-1",
              requestId: "input-request-1",
            },
          },
        });
      }
    });

    expect(result.current.pendingUserInput).toBeUndefined();
    expect(result.current.inputRequestThreadKeys).toEqual({});
    expect(result.current.pendingStatusText).toBe("Thinking");
  });

  it("recovers pending user input from thread hydration after a renderer restart", async () => {
    const pendingRequest: AppServerToolRequestUserInputNotification = {
      method: "item/tool/requestUserInput",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "input-1",
        requestId: "input-request-1",
        questions: [
          {
            id: "approach",
            header: "Approach",
            question: "Which path should I take?",
            isOther: false,
            isSecret: false,
            options: [
              {
                label: "Small patch (Recommended)",
                description: "Keep this scoped.",
              },
            ],
          },
        ],
      },
    };
    const desktopApi: DesktopApi = {
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        pendingRequest,
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    expect(result.current.activeTurnId).toBe("turn-1");
    expect(result.current.pendingStatusText).toBe("Waiting for input");
    expect(result.current.inputRequestThreadKeys).toEqual({
      "codex:thread-1": true,
    });
    expect(result.current.pendingUserInput).toMatchObject({
      requestId: "input-request-1",
      questions: [{ id: "approach" }],
    });
  });

  it.each([
    { restoration: "notification", phase: "answering" },
    { restoration: "notification", phase: "review" },
    { restoration: "hydration", phase: "answering" },
    { restoration: "hydration", phase: "review" },
  ] as const)("preserves questionnaire drafts during $restoration in $phase", async ({ restoration, phase }) => {
    const listeners = new Set<Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]>();
    const pendingRequest: AppServerToolRequestUserInputNotification = {
      method: "item/tool/requestUserInput",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        requestId: "questionnaire-1",
        questions: ["approach", "scope"].map((id) => ({
          id,
          header: id,
          question: `Choose ${id}`,
          isOther: true,
          isSecret: false,
          options: [],
        })),
      },
    };
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        pendingRequest,
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      }),
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi,
      thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
    }));
    await waitForThreadHydration(result);
    act(() => {
      result.current.updatePendingUserInput("questionnaire-1", (state) => ({
        ...state,
        phase,
        currentIndex: 1,
        answers: [
          { kind: "text", value: "Keep this scoped" },
          phase === "review" ? { kind: "text", value: "Desktop" } : null,
        ],
      }));
    });
    const draft = result.current.pendingUserInput;
    act(() => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "mcpServer/elicitation/request",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              requestId: "login-1",
              serverName: "github",
              mode: "url",
              _meta: null,
              message: "Reconnect GitHub.",
              url: "https://example.test/login",
              elicitationId: "elicitation-1",
            },
          },
        });
        listener({
          backend: "codex",
          notification: {
            method: "serverRequest/resolved",
            params: { threadId: "thread-1", requestId: "login-1" },
          },
        });
      }
    });
    if (restoration === "notification") {
      act(() => {
        for (const listener of listeners) {
          listener({ backend: "codex", notification: pendingRequest });
        }
      });
    } else {
      await act(async () => { await result.current.reload(); });
    }
    expect(result.current.pendingMcpInteraction).toBeUndefined();
    expect(result.current.pendingUserInput).toBe(draft);
  });

  it("does not reintroduce thinking when a request resolves after turn completion", async () => {
    const agentEventListeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => {
          agentEventListeners.delete(listener);
        };
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );
    await flushReactUpdates();

    await waitForThreadHydration(result);

    await act(async () => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "item/tool/requestUserInput",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              itemId: "input-1",
              requestId: "input-request-1",
              questions: [
                {
                  id: "approach",
                  header: "Approach",
                  question: "Which path should I take?",
                  isOther: false,
                  isSecret: false,
                  options: [
                    {
                      label: "Small patch (Recommended)",
                      description: "Keep this scoped.",
                    },
                  ],
                },
              ],
            },
          },
        });
      }
    });

    expect(result.current.activeTurnId).toBe("turn-1");
    expect(result.current.pendingStatusText).toBe("Waiting for input");

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              turn: {
                id: "turn-1",
                status: "completed",
                output: [],
              },
            },
          },
        });
        listener({
          backend: "codex",
          notification: {
            method: "serverRequest/resolved",
            params: {
              threadId: "thread-1",
              requestId: "input-request-1",
            },
          },
        });
      }
    });

    expect(result.current.activeTurnId).toBeUndefined();
    expect(result.current.pendingUserInput).toBeUndefined();
    expect(result.current.pendingStatusText).toBeUndefined();
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();
    await flushReactUpdates();
  });

  it("surfaces MCP elicitations as pending MCP interactions instead of approval", async () => {
    const agentEventListeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => {
          agentEventListeners.delete(listener);
        };
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "mcpServer/elicitation/request",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              requestId: "mcp-request-1",
              serverName: "playwright",
              mode: "form",
              _meta: {
                tool_description: "List, create, close, or select a browser tab.",
              },
              message: "Allow the playwright MCP server to run tool \"browser_tabs\"?",
              requestedSchema: {
                type: "object",
                properties: {},
              },
            },
          },
        });
      }
    });

    expect(result.current.pendingStatusText).toBe("Waiting for MCP approval");
    expect(result.current.pendingRequest).toBeUndefined();
    expect(result.current.pendingUserInput).toBeUndefined();
    expect(result.current.pendingMcpInteraction).toMatchObject({
      method: "mcpServer/elicitation/request",
      requestId: "mcp-request-1",
      serverName: "playwright",
      mode: "form",
      form: {
        empty: true,
        fields: [],
      },
    });

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "serverRequest/resolved",
            params: {
              threadId: "thread-1",
              requestId: "mcp-request-1",
            },
          },
        });
      }
    });

    expect(result.current.pendingMcpInteraction).toBeUndefined();
    expect(result.current.pendingStatusText).toBe("Thinking");
  });

  it("keeps a workflow approval through provider completion without reviving the turn on reload", async () => {
    let emit!: (event: AgentEvent) => void;
    const threadId = "thread-1";
    const thread = buildThread({ id: threadId, updatedAt: 1_000 });
    const request = {
      method: "mcpServer/elicitation/request",
      params: {
        threadId, turnId: null, requestId: "workflow-approval", workflowApproval: true,
        serverName: "PwrAgent Workflow", mode: "form", message: "Continue?", _meta: null,
        requestedSchema: { type: "object", properties: {} },
      },
    } as const;
    let pendingRequest: AppServerPendingRequestNotification | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: listener => { emit = listener; return () => undefined; },
      readThread: async () => ({ ...readThreadResponse({ entries: [], hasPreviousPage: false }), pendingRequest }),
    };
    const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
    await waitForThreadHydration(result);
    const turnId = "trigger";
    act(() => emit({ backend: "codex", notification: {
      method: "turn/started", params: { threadId, turnId, turn: { id: turnId, status: "inProgress" } },
    } }));
    pendingRequest = request;
    act(() => emit({ backend: "codex", notification: request }));
    expect(result.current.activeTurnId).toBe(turnId);
    expect(result.current.pendingMcpInteraction?.requestId).toBe(request.params.requestId);
    act(() => emit({ backend: "codex", notification: {
      method: "turn/completed", params: { threadId, turnId, turn: { id: turnId, status: "completed", output: [] } },
    } }));
    expect(result.current.activeTurnId).toBeUndefined();
    expect(result.current.pendingMcpInteraction?.requestId).toBe(request.params.requestId);
    expect(result.current.pendingStatusText).toBe("Waiting for MCP approval");
    act(() => emit({ backend: "codex", notification: {
      method: "thread/status/changed", params: { threadId, status: { type: "notLoaded" } },
    } }));
    expect(result.current.pendingStatusText).toBe("Waiting for MCP approval");
    act(() => emit({ backend: "codex", notification: {
      method: "turn/cancelled", params: { threadId, turnId, turn: { id: turnId, status: "cancelled" } },
    } }));
    expect(result.current.pendingMcpInteraction?.requestId).toBe(request.params.requestId);
    // An authoritative idle read must also clear a subsequently missed turn
    // completion without dropping the still-outstanding workflow card.
    act(() => emit({ backend: "codex", notification: {
      method: "turn/started", params: { threadId, turnId: "next", turn: { id: "next", status: "inProgress" } },
    } }));
    expect(result.current.activeTurnId).toBe("next");
    await act(async () => { await result.current.reload(); });
    expect(result.current.activeTurnId).toBeUndefined();
    expect(result.current.pendingMcpInteraction?.requestId).toBe(request.params.requestId);
    pendingRequest = undefined;
    act(() => emit({ backend: "codex", notification: {
      method: "serverRequest/resolved", params: { threadId, requestId: request.params.requestId },
    } }));
    expect(result.current.pendingMcpInteraction).toBeUndefined();
    expect(result.current.pendingStatusText).toBeUndefined();
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();
  });

  it("clears pending MCP interactions when the turn is cancelled", async () => {
    const agentEventListeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => {
          agentEventListeners.delete(listener);
        };
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "mcpServer/elicitation/request",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              requestId: "mcp-request-cancelled",
              serverName: "playwright",
              mode: "form",
              _meta: null,
              message: "Allow the playwright MCP server to run tool \"browser_tabs\"?",
              requestedSchema: {
                type: "object",
                properties: {},
              },
            },
          },
        });
      }
    });

    expect(result.current.pendingMcpInteraction?.requestId).toBe(
      "mcp-request-cancelled"
    );

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "turn/cancelled",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              turn: {
                id: "turn-1",
                status: "cancelled",
              },
            },
          },
        });
      }
    });

    expect(result.current.pendingMcpInteraction).toBeUndefined();
    expect(result.current.pendingRequest).toBeUndefined();
    expect(result.current.pendingUserInput).toBeUndefined();
    expect(result.current.pendingStatusText).toBeUndefined();
  });

  it("keeps a redisplayed MCP request when the previous submit finishes", async () => {
    let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => { emit = listener; return () => undefined; },
      readThread: async () => readThreadResponse({ entries: [], hasPreviousPage: false }),
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi, thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
    }));
    await waitForThreadHydration(result);
    const request = (requestId: string): AgentEvent => ({
      backend: "codex", notification: {
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "thread-1", turnId: "turn-1", requestId,
          serverName: "codex_apps", mode: "url", message: "Reconnect GitHub",
          url: "https://chatgpt.com/connector", elicitationId: requestId,
        },
      },
    });
    act(() => {
      emit(request("58"));
      emit({ backend: "codex", notification: { method: "serverRequest/resolved", params: {
        threadId: "thread-1", turnId: "turn-1", requestId: "58",
      } } });
      emit(request("57"));
      result.current.clearPendingRequest("58");
    });
    expect(result.current.pendingMcpInteraction?.requestId).toBe("57");
    expect(result.current.pendingStatusText).toBe("Waiting for MCP approval");
  });

  it.each(["idle", "active"] as const)("keeps the provider's %s status after resolving hydrated folder trust", async (threadStatus) => {
    const threadId = "thread-1";
    const backend = "acp:grok";
    const requestId = "folder-trust";
    let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => { emit = listener; return () => undefined; },
      readThread: async () => ({
        ...readThreadResponse({ entries: [], hasPreviousPage: false }), backend, threadStatus,
        pendingRequest: {
          method: "mcpServer/elicitation/request",
          params: {
            threadId, turnId: null, requestId, serverName: "Grok", mode: "form",
            message: "Trust this workspace in Grok?", requestedSchema: { type: "object", properties: {} },
          },
        },
      }),
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi, thread: { ...buildThread({ id: threadId, updatedAt: 1_000 }), source: backend },
    }));
    await waitFor(() => expect(result.current.pendingMcpInteraction?.requestId).toBe(requestId));
    act(() => emit({ backend, notification: { method: "serverRequest/resolved", params: { threadId, requestId } } }));
    expect(result.current.pendingMcpInteraction).toBeUndefined();
    expect(result.current.pendingStatusText).toBe(threadStatus === "active" ? "Thinking" : undefined);
    expect(result.current.threadBusy).toBe(threadStatus === "active");
  });

  it.each(["idle", "active"] as const)("settles a stale MCP wait when a fresh %s read has no request", async (threadStatus) => {
    let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
    const readThread = vi.fn().mockResolvedValue(readThreadResponse({ entries: [], hasPreviousPage: false }));
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => { emit = listener; return () => undefined; }, readThread,
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi, thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
    }));
    await waitForThreadHydration(result);
    act(() => emit({ backend: "codex", notification: {
      method: "mcpServer/elicitation/request", params: {
        threadId: "thread-1", turnId: "turn-1", requestId: "57",
        serverName: "codex_apps", mode: "url", message: "Reconnect GitHub",
        url: "https://chatgpt.com/connector", elicitationId: "57",
      },
    } }));
    expect(result.current.pendingMcpInteraction).toBeDefined();
    readThread.mockResolvedValue({ ...readThreadResponse({ entries: [], hasPreviousPage: false }), threadStatus });
    await act(async () => { await result.current.reload(); });
    expect(result.current.pendingMcpInteraction).toBeUndefined();
    expect(result.current.activeTurnId).toBe(threadStatus === "active" ? "turn-1" : undefined);
    expect(result.current.threadBusy).toBe(threadStatus === "active");
  });

  it.each(["new request", "resolved request"])("preserves newer MCP lifecycle over a racing read: %s", async (transition) => {
    let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
    let resolveRead!: (response: AppServerReadThreadResponse) => void;
    const request: AgentEvent = { backend: "codex", notification: {
      method: "mcpServer/elicitation/request", params: {
        threadId: "thread-1", turnId: "turn-1", requestId: "57",
        serverName: "codex_apps", mode: "url", message: "Reconnect GitHub",
        url: "https://chatgpt.com/connector", elicitationId: "57",
      },
    } };
    const empty = readThreadResponse({ entries: [], hasPreviousPage: false });
    const readThread = vi.fn().mockResolvedValueOnce(empty).mockImplementation(() =>
      new Promise<AppServerReadThreadResponse>((resolve) => { resolveRead = resolve; }));
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => { emit = listener; return () => undefined; }, readThread,
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi, thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
    }));
    await waitForThreadHydration(result);
    if (transition === "resolved request") act(() => emit(request));
    let pendingRead!: Promise<void>;
    act(() => { pendingRead = result.current.reload(); });
    await waitFor(() => expect(readThread).toHaveBeenCalledTimes(2));
    act(() => emit(transition === "new request" ? request : {
      backend: "codex", notification: { method: "serverRequest/resolved", params: {
        threadId: "thread-1", turnId: "turn-1", requestId: "57",
      } },
    }));
    await act(async () => {
      resolveRead(transition === "new request" ? empty : {
        ...empty, threadStatus: "active",
        pendingRequest: request.notification as NonNullable<AppServerReadThreadResponse["pendingRequest"]>,
      });
      await pendingRead;
    });
    if (transition === "new request") {
      expect(result.current.pendingMcpInteraction?.requestId).toBe("57");
      expect(result.current.pendingStatusText).toBe("Waiting for MCP approval");
    } else {
      expect(result.current.pendingMcpInteraction).toBeUndefined();
    }
  });

  it.each(["same", "different"])("restores an in-flight URL request according to the completing server: %s", async (server) => {
    let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
    const deferred = Promise.withResolvers<AppServerReadThreadResponse>();
    const readThread = vi.fn(() => deferred.promise);
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => { emit = listener; return () => undefined; }, readThread,
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi, thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
    }));
    await waitFor(() => expect(readThread).toHaveBeenCalled());
    act(() => {
      emit({ backend: "codex", notification: { method: "serverRequest/resolved", params: {
        threadId: "thread-1", requestId: "unrelated",
      } } });
      emit({ backend: "codex", notification: { method: "mcpServer/elicitation/complete", params: {
        threadId: "thread-1", serverName: server, elicitationId: "link",
      } } });
    });
    await act(async () => deferred.resolve({
      ...readThreadResponse({ entries: [], hasPreviousPage: false }), threadStatus: "active",
      pendingRequest: { method: "mcpServer/elicitation/request", params: {
        threadId: "thread-1", turnId: "t", requestId: "r1", serverName: "same",
        mode: "url", message: "Sign in", url: "https://example.test/", elicitationId: "link",
      } },
    }));
    await waitForThreadHydration(result);
    expect(result.current.pendingMcpInteraction?.requestId).toBe(server === "same" ? undefined : "r1");
  });

  it("clears a pending URL elicitation when mcpServer/elicitation/complete arrives and preserves cost on contextWindow updates", async () => {
    let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
    const empty = readThreadResponse({ entries: [], hasPreviousPage: false });
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => { emit = listener; return () => undefined; },
      readThread: vi.fn().mockResolvedValue(empty),
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi,
      thread: {
        ...buildThread({ id: "thread-acp-1", updatedAt: 1_000 }),
        source: "acp:kimi",
      },
    }));
    await waitForThreadHydration(result);

    act(() => emit({
      backend: "acp:kimi",
      notification: {
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "thread-acp-1",
          turnId: "turn-1",
          requestId: "req-99",
          serverName: "kimi",
          mode: "url",
          message: "Complete OAuth",
          url: "https://example.com/oauth",
          elicitationId: "elicit-oauth-1",
          _meta: null,
        },
      },
    }));
    expect(result.current.pendingMcpInteraction?.url?.elicitationId).toBe("elicit-oauth-1");

    act(() => emit({
      backend: "acp:kimi",
      notification: {
        method: "mcpServer/elicitation/complete",
        params: { threadId: "thread-acp-1", serverName: "another", elicitationId: "elicit-oauth-1" },
      },
    }));
    expect(result.current.pendingMcpInteraction?.requestId).toBe("req-99");

    act(() => emit({
      backend: "acp:kimi",
      notification: {
        method: "mcpServer/elicitation/complete",
        params: {
          threadId: "thread-acp-1",
          elicitationId: "elicit-oauth-1",
        },
      },
    }));
    expect(result.current.pendingMcpInteraction).toBeUndefined();

    act(() => emit({
      backend: "acp:kimi",
      notification: {
        method: "thread/contextWindow/updated",
        params: {
          threadId: "thread-acp-1",
          usedTokens: 40_000,
          modelContextWindow: 200_000,
          cost: { amount: 0.045, currency: "USD" },
        },
      },
    }));
    expect(result.current.contextWindow?.cost).toEqual({
      amount: 0.045,
      currency: "USD",
    });

    // Follow-up tokenUsage update without cost must preserve reported session cost.
    act(() => emit({
      backend: "acp:kimi",
      notification: {
        method: "thread/tokenUsage/updated",
        params: {
          threadId: "thread-acp-1",
          tokenUsage: {
            modelContextWindow: 200_000,
            last: {
              inputTokens: 42_000,
              cachedInputTokens: 2_000,
              outputTokens: 3_000,
              reasoningOutputTokens: 0,
              totalTokens: 45_000,
            },
            total: {
              inputTokens: 42_000,
              cachedInputTokens: 2_000,
              outputTokens: 3_000,
              reasoningOutputTokens: 0,
              totalTokens: 45_000,
            },
          },
        },
      },
    }));
    expect(result.current.contextWindow?.totalTokens).toBe(45_000);
    expect(result.current.contextWindow?.cost).toEqual({
      amount: 0.045,
      currency: "USD",
    });

    // Follow-up costless contextWindow update must update tokens and still preserve cost.
    act(() => emit({
      backend: "acp:kimi",
      notification: {
        method: "thread/contextWindow/updated",
        params: {
          threadId: "thread-acp-1",
          usedTokens: 60_000,
          modelContextWindow: 200_000,
        },
      },
    }));
    expect(result.current.contextWindow?.totalTokens).toBe(60_000);
    expect(result.current.contextWindow?.cost).toEqual({
      amount: 0.045,
      currency: "USD",
    });
  });

  it("hydrates reported session cost from replay.contextWindow on thread read", async () => {
    const response = readThreadResponse({
      entries: [],
      hasPreviousPage: false,
    });
    response.replay.contextWindow = {
      usedTokens: 32_000,
      modelContextWindow: 200_000,
      cost: { amount: 0.08, currency: "USD" },
    };
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread: vi.fn().mockResolvedValue(response),
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi,
      thread: {
        ...buildThread({ id: "thread-acp-replay-cost", updatedAt: 1_000 }),
        source: "acp:kimi",
      },
    }));
    await waitForThreadHydration(result);

    expect(result.current.contextWindow).toMatchObject({
      totalTokens: 32_000,
      modelContextWindow: 200_000,
      cost: { amount: 0.08, currency: "USD" },
    });
  });

  it("updates and clears pending MCP interactions", async () => {
    const agentEventListeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => {
          agentEventListeners.delete(listener);
        };
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "mcpServer/elicitation/request",
            params: {
              threadId: "thread-1",
              turnId: null,
              requestId: "mcp-request-2",
              serverName: "github",
              mode: "form",
              _meta: null,
              message: "Provide a repository.",
              requestedSchema: {
                type: "object",
                required: ["repo"],
                properties: {
                  repo: {
                    type: "string",
                    title: "Repository",
                  },
                },
              },
            },
          },
        });
      }
    });

    act(() => {
      result.current.updatePendingMcpInteraction("mcp-request-2", (state) => ({
        ...state,
        form: state.form
          ? {
              ...state.form,
              fields: state.form.fields.map((field) =>
                field.key === "repo" && field.kind === "string"
                  ? { ...field, value: "pwrdrvr/PwrAgent" }
                  : field
              ),
            }
          : state.form,
      }));
    });

    expect(result.current.pendingMcpInteraction?.form?.fields[0]).toMatchObject({
      key: "repo",
      value: "pwrdrvr/PwrAgent",
    });

    act(() => {
      result.current.clearPendingRequest("mcp-request-2", "Thinking");
    });

    expect(result.current.pendingMcpInteraction).toBeUndefined();
    expect(result.current.pendingStatusText).toBe("Thinking");
  });

  it("rereads a partially hydrated transcript after turn completion when only the user message is present", async () => {
    const agentEventListeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const readThread = vi
      .fn()
      .mockImplementationOnce(
        async ({
          backend,
          threadId,
        }: {
          backend?: AppServerBackendKind;
          threadId: string;
        }) => ({
          backend: backend ?? "codex",
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries: [
              {
                type: "message" as const,
                id: `${threadId}-message-1`,
                role: "user" as const,
                text: "Let's test creating a new thread again",
              },
            ],
            messages: [
              {
                id: `${threadId}-message-1`,
                role: "user" as const,
                text: "Let's test creating a new thread again",
              },
            ],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          },
        })
      )
      .mockImplementationOnce(
        async ({
          backend,
          threadId,
        }: {
          backend?: AppServerBackendKind;
          threadId: string;
        }) => ({
          backend: backend ?? "codex",
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries: [
              {
                type: "message" as const,
                id: `${threadId}-message-1`,
                role: "user" as const,
                text: "Let's test creating a new thread again",
              },
              {
                type: "message" as const,
                id: `${threadId}-message-2`,
                role: "assistant" as const,
                text: "The new thread is live and the reply has been hydrated.",
              },
            ],
            messages: [
              {
                id: `${threadId}-message-1`,
                role: "user" as const,
                text: "Let's test creating a new thread again",
              },
              {
                id: `${threadId}-message-2`,
                role: "assistant" as const,
                text: "The new thread is live and the reply has been hydrated.",
              },
            ],
            lastAssistantMessage: "The new thread is live and the reply has been hydrated.",
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          },
        })
      );

    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => {
          agentEventListeners.delete(listener);
        };
      },
      readThread,
    };

    const thread = buildThread({ id: "thread-1", updatedAt: 2_000 });

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread,
      })
    );

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(result.current.entries).toHaveLength(1);
    });

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              turn: {
                id: "turn-1",
                status: "completed",
                output: [],
              },
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(result.current.entries).toHaveLength(2);
    });
    expect(result.current.entries[1]).toMatchObject({
      role: "assistant",
      text: "The new thread is live and the reply has been hydrated.",
    });
  });

  it("updates a live Auto review in place with the denial rationale", async () => {
    const listeners = new Set<(event: AgentEvent) => void>();
    const readThread = vi.fn(async (): Promise<AppServerReadThreadResponse> => ({
      backend: "codex", fetchedAt: 1000, threadId: "thread-1",
      replay: { entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
    }));
    const desktopApi: DesktopApi = {
      readThread,
      onAgentEvent: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi, thread: buildThread({ id: "thread-1", updatedAt: 1000 }),
    }));
    await waitFor(() => expect(readThread).toHaveBeenCalled());
    const publish = (completed: boolean) => act(() => {
      for (const listener of listeners) listener({ backend: "codex", notification: {
        method: completed ? "item/completed" : "item/started",
        params: { threadId: "thread-1", turnId: "turn-1", item: {
          id: "auto-review-1", type: "autoApprovalReview",
          text: completed ? "Auto review: Denied" : "Auto review: Reviewing",
          data: { status: completed ? "failed" : "in_progress", detail: completed ? "The destination is outside the authorized scope." : "Reviewing network request" },
        } },
      } });
    });
    publish(false);
    await waitFor(() => expect(result.current.entries.some((entry) => entry.type === "activity"
      && entry.details.some((detail) => detail.label === "Auto review: Reviewing"))).toBe(true));
    publish(true);
    await waitFor(() => {
      const details = result.current.entries.flatMap((entry) => entry.type === "activity" ? entry.details : []);
      expect(details.filter((detail) => detail.id === "auto-review-1")).toEqual([expect.objectContaining({
        label: "Auto review: Denied", status: "failed", markdown: "The destination is outside the authorized scope.",
      })]);
    });
  });

  it("renders live review items without synthesizing an assistant completion message", async () => {
    const agentEventListeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend?: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [
            {
              type: "message" as const,
              id: `${threadId}-message-1`,
              role: "assistant" as const,
              text: `Loaded ${threadId}`,
            },
          ],
          messages: [
            {
              id: `${threadId}-message-1`,
              role: "assistant" as const,
              text: `Loaded ${threadId}`,
            },
          ],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })
    );

    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => {
          agentEventListeners.delete(listener);
        };
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(result.current.entries).toHaveLength(1);
    });

    act(() => {
      result.current.addOptimisticReviewEntry("Review changes against main");
    });

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "item/completed",
            params: {
              threadId: "thread-1",
              turnId: "turn-review-1",
              item: {
                id: "turn-review-1-item-entered",
                type: "enteredReviewMode",
                review: "changes against 'main'",
              },
            },
          },
        });
        listener({
          backend: "codex",
          notification: {
            method: "item/completed",
            params: {
              threadId: "thread-1",
              turnId: "turn-review-1",
              item: {
                id: "turn-review-1-item",
                type: "exitedReviewMode",
                review: "No findings. Ready to merge.",
                data: {
                  reviewer: {
                    backend: "codex",
                    model: "gpt-5.6-sol",
                    reasoningEffort: "high",
                  },
                  reviewOutput: {
                    findings: [],
                    overall_correctness: "patch is correct",
                    overall_explanation: "No findings. Ready to merge.",
                    overall_confidence_score: 0.92,
                  },
                },
              },
            },
          },
        });
        listener({
          backend: "codex",
          notification: {
            method: "item/agentMessage/delta",
            params: {
              threadId: "thread-1",
              turnId: "turn-review-1",
              itemId: "turn-review-1-assistant",
              delta: "No findings. Ready to merge.",
            },
          },
        });
        listener({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-1",
              turnId: "turn-review-1",
              turn: {
                id: "turn-review-1",
                status: "completed",
                output: [{ type: "text", text: "No findings. Ready to merge." }],
              },
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(
        result.current.entries.map((entry) =>
          entry.type === "message" ? `${entry.role}:${entry.text}` : `${entry.type}:${entry.id}`
        )
      ).toEqual([
        "assistant:Loaded thread-1",
        "review:turn-review-1-item-entered",
        "review:turn-review-1-item",
      ]);
      expect(result.current.entries[1]).toMatchObject({
        type: "review",
        review: "Review changes against main",
        displayText: "Review changes against main",
      });
      expect(result.current.entries[2]).toMatchObject({
        type: "review",
        reviewer: {
          backend: "codex",
          model: "gpt-5.6-sol",
          reasoningEffort: "high",
        },
      });
    });
    expect(result.current.response?.replay.messages).toHaveLength(1);
    expect(result.current.messages).toEqual([
      expect.objectContaining({
        role: "assistant",
        text: "Loaded thread-1",
      }),
    ]);
  });

  it.each([[false, false], [true, false], [false, true], [true, true]])("hides native review instructions live and on reload (remote: %s, prompt first: %s)", async (remote, promptFirst) => {
    const text = "Review the code changes against the base branch 'origin/main'. The merge base commit for this comparison is abc123. Run git diff abc123 to inspect the changes relative to origin/main. Provide prioritized, actionable findings.";
    let emit: (event: AgentEvent) => void = () => undefined;
    let entries: AppServerThreadEntry[] = [];
    const target = { scope: "remote" as const, instanceId: "owner-m5" };
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => { emit = listener; return () => undefined; },
      readThread: async () => ({
        backend: "codex", threadId: "thread-1", fetchedAt: Date.now(),
        replay: {
          entries,
          messages: entries.flatMap((entry) => entry.type === "message" ? [entry] : []),
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      }),
    };
    const thread: NavigationThreadSummary = {
      ...buildThread({ id: "thread-1", updatedAt: 1_000 }),
      ...(remote ? { federation: {
        ref: { backend: "codex" as const, target, threadId: "thread-1" },
        instanceLabel: "Remote", capabilities: ["thread_detail", "event_subscriptions"],
      } } : {}),
    };
    const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
    await waitForThreadHydration(result);
    const emitItem = (method: "item/started" | "item/completed", turnId: string, item: Record<string, unknown>) => {
      act(() => emit({ backend: "codex", ...(remote ? { federationTarget: target } : {}),
        notification: { method, params: { threadId: "thread-1", turnId, item } },
      } as AgentEvent));
    };
    if (promptFirst) {
      emitItem("item/started", "review-turn", { type: "userMessage", id: "generated", content: [{ type: "text", text }] });
    }
    emitItem("item/completed", "review-turn", { type: "enteredReviewMode", id: "review", review: "changes against 'origin/main'" });
    for (const method of ["item/started", "item/completed"] as const) {
      emitItem(method, "review-turn", { type: "userMessage", id: "generated", content: [{ type: "text", text }] });
      expect(result.current.entries.some((entry) => entry.id === "generated")).toBe(false);
      expect(result.current.messages.some((message) => message.id === "generated")).toBe(false);
    }
    emitItem("item/completed", "user-turn", { type: "userMessage", id: "authored", content: [{ type: "text", text }] });
    expect(result.current.messages.some((message) => message.id === "authored")).toBe(true);
    const inlineText = "<pwragent-inline-review-instructions>\nInspect this diff and report findings.\n</pwragent-inline-review-instructions>";
    for (const method of ["item/started", "item/completed"] as const) {
      emitItem(method, "inline-turn", { type: "userMessage", id: "inline-internal", content: [{ type: "text", text: inlineText }] });
      expect(result.current.entries.some((entry) => entry.id === "inline-internal")).toBe(false);
      expect(result.current.messages.some((message) => message.id === "inline-internal")).toBe(false);
    }

    entries = [
      { type: "review", id: "review", review: "Review changes against origin/main", displayText: "Review changes against origin/main", turn: { id: "review-turn", status: "in_progress" } },
      { type: "message", id: "generated", role: "user", text, turn: { id: "review-turn", status: "in_progress" } },
      { type: "message", id: "authored", role: "user", text, turn: { id: "user-turn", status: "completed" } },
    ];
    entries.push({ type: "message", id: "inline-internal", role: "user", text: inlineText, turn: { id: "inline-turn", status: "completed" } });
    await act(async () => { await result.current.reload(); });
    expect(result.current.entries.map((entry) => entry.id)).toEqual(["review", "authored"]);
    expect(result.current.messages.map((message) => message.id)).toEqual(["authored"]);
  });

  it("drops a finished turn's live tool rows once the replay settles that turn", async () => {
    // A command Codex parses into actions replays as `<item>-<n>` details with
    // no command text, so the live row (bare item id, command kept) never
    // matches a replay row by content.
    const readItem = {
      type: "commandExecution",
      id: "exec-read",
      command: "sed -n 1,80p src/registry.ts",
      cwd: "/repo",
      status: "completed",
      exitCode: 0,
      aggregatedOutput: "",
      commandActions: [{ type: "read", command: "sed -n 1,80p src/registry.ts", name: "registry.ts", path: "/repo/src/registry.ts" }],
    };
    const settledTurn = { id: "turn-1", status: "completed" as const, durationMs: 90_000 };
    const settledReplay: AppServerThreadEntry[] = [
      {
        type: "activity",
        id: "activity-exec-read",
        summary: "Explored 1 file",
        details: [{ id: "exec-read-1", kind: "read", label: "Read registry.ts", path: "/repo/src/registry.ts", status: "completed" }],
        turn: settledTurn,
      },
      { type: "message", id: "final", role: "assistant", phase: "final", text: "Done.", turn: settledTurn },
    ];
    let emit: (event: AgentEvent) => void = () => undefined;
    let settled = false;
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => { emit = listener; return () => undefined; },
      readThread: async () => ({
        backend: "codex", threadId: "thread-1", fetchedAt: Date.now(),
        replay: {
          entries: settled ? settledReplay : [],
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      }),
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi,
      thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
    }));
    await waitForThreadHydration(result);
    const send = (method: string, params: Record<string, unknown>) => {
      act(() => emit({
        backend: "codex",
        notification: { method, params: { threadId: "thread-1", turnId: "turn-1", ...params } },
      } as AgentEvent));
    };

    send("turn/started", { turn: { id: "turn-1", status: "inProgress" } });
    send("item/started", { item: { ...readItem, status: "inProgress" } });
    send("item/completed", { item: readItem });
    const liveToolRows = () =>
      result.current.entries.filter((entry) => entry.id.startsWith("live-tools-"));
    expect(liveToolRows()).toHaveLength(1);

    settled = true;
    send("turn/completed", { turn: { id: "turn-1", status: "completed", output: [] } });

    await waitFor(() => {
      expect(result.current.entries.map((entry) => entry.id)).toContain("activity-exec-read");
    });
    expect(liveToolRows()).toEqual([]);
  });

  it.each([false, true])(
    "keeps retained review cards before newer turns after reload and reselection (turn anchor: %s)",
    async (hasTurnAnchor) => {
      let agentEventHandler: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
      let hydratedEntries: AppServerThreadEntry[] = [];
      const desktopApi: DesktopApi = {
        onAgentEvent: (listener) => {
          agentEventHandler = listener;
          return () => undefined;
        },
        readThread: async ({ threadId }) => readThreadResponse({
          threadId,
          entries: threadId === "thread-1" ? hydratedEntries : [],
          hasPreviousPage: true,
          previousCursor: "older",
        }),
      };
      const { result, rerender } = renderHook(({ thread }) => useThreadSessionState({
        desktopApi,
        thread,
      }), {
        initialProps: { thread: buildThread({ id: "thread-1", updatedAt: 1_000 }) },
      });
      await waitForThreadHydration(result);

      act(() => {
        for (const [index, type] of ["enteredReviewMode", "exitedReviewMode"].entries()) {
          agentEventHandler?.({
            backend: "codex",
            notification: {
              method: "item/completed",
              params: {
                threadId: "thread-1",
                turnId: "old-review",
                item: {
                  id: type,
                  type,
                  createdAt: 1_800_000_002_000 + index * 1_000,
                  review: index === 0 ? "Review changes against main" : "Old findings.",
                },
              },
            },
          });
        }
        agentEventHandler?.({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-1",
              turnId: "old-review",
              turn: { id: "old-review", status: "completed", output: [] },
            },
          },
        });
      });
      expect(result.current.entries.map((entry) => entry.id)).toEqual([
        "enteredReviewMode", "exitedReviewMode",
      ]);

      hydratedEntries = [
        ...(hasTurnAnchor ? [{
          ...messageEntry({ id: "old-context", text: "Checking changes", createdAt: 1_800_000_002_500 }),
          turn: { id: "old-review", status: "completed" as const },
        }] : []),
        { ...messageEntry({ id: "fixes", text: "Fixed the findings", createdAt: 1_800_000_004_000 }),
          turn: { id: "fix-turn", status: "completed" } },
        reviewEntry({ id: "new-review", review: "New findings", createdAt: 1_800_000_005_000, turnId: "new-review-turn" }),
        { ...messageEntry({ id: "latest", text: "Latest response", createdAt: 1_800_000_006_000 }),
          turn: { id: "latest-turn", status: "completed" } },
      ];
      const expectedIds = [
        "enteredReviewMode", ...(hasTurnAnchor ? ["old-context"] : []),
        "exitedReviewMode", "fixes", "new-review", "latest",
      ];
      await act(async () => { await result.current.reload(); });
      expect(result.current.entries.map((entry) => entry.id)).toEqual(expectedIds);

      rerender({ thread: buildThread({ id: "thread-2", updatedAt: 1_000 }) });
      await waitForThreadHydration(result, "thread-2");
      rerender({ thread: buildThread({ id: "thread-1", updatedAt: 2_000 }) });
      await act(async () => { await result.current.reload(); });
      expect(result.current.entries.map((entry) => entry.id)).toEqual(expectedIds);
    },
  );

  it("merges retained reviews with a newer transcript in linear work", async () => {
    const measure = async (count: number): Promise<number> => {
      let entryReads = 0;
      const entries = Array.from({ length: count }, (_, index) => new Proxy({
        ...messageEntry({
          id: `newer-${index}`,
          text: `Newer response ${index}`,
          createdAt: 1_800_000_010_000 + index,
        }),
        turn: { id: `newer-turn-${index}`, status: "completed" as const },
      }, {
        get(target, property, receiver) {
          if (property === "type" || property === "id" || property === "createdAt") {
            entryReads += 1;
          }
          return Reflect.get(target, property, receiver);
        },
      }));
      const desktopApi: DesktopApi = {
        onAgentEvent: () => () => undefined,
        readThread: async () => readThreadResponse({ entries, hasPreviousPage: false }),
      };
      const { result, unmount } = renderHook(() => useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      }));
      await waitForThreadHydration(result);
      entryReads = 0;
      act(() => {
        for (let index = 0; index < count; index += 1) {
          result.current.upsertLiveTranscriptEntry(reviewEntry({
            id: `old-review-${index}`,
            review: `Old findings ${index}`,
            createdAt: 1_800_000_001_000 + index,
            turnId: `old-turn-${index}`,
          }));
        }
      });
      const reads = entryReads;
      expect(result.current.entries.map((entry) => entry.id)).toEqual([
        ...Array.from({ length: count }, (_, index) => `old-review-${index}`),
        ...Array.from({ length: count }, (_, index) => `newer-${index}`),
      ]);
      unmount();
      return reads;
    };
    const small = await measure(100);
    const large = await measure(200);
    expect(small).toBeGreaterThan(0);
    // Doubling both streams must not quadruple transcript visits. No timing
    // threshold: this counts entry accesses, including candidate matching.
    expect(large).toBeLessThan(small * 2.5);
  });

  it.each([false, true])(
    "retains live review cards through lagging refreshes (pagination: %s)",
    async (supportsPagination) => {
      let agentEventHandler:
        | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
        | undefined;
      let hydratedEntries: AppServerThreadEntry[] = [];
      const desktopApi: DesktopApi = {
        onAgentEvent: (listener) => {
          agentEventHandler = listener;
          return () => undefined;
        },
        readThread: async ({ backend, threadId }) => ({
          backend: backend ?? "codex",
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries: threadId === "thread-1" ? hydratedEntries : [],
            messages: [],
            pagination: { supportsPagination, hasPreviousPage: false },
          },
        }),
      };
      const { result, rerender } = renderHook(({ thread }) => useThreadSessionState({
        desktopApi,
        thread,
      }), {
        initialProps: { thread: buildThread({ id: "thread-1", updatedAt: 1_000 }) },
      });
      await waitForThreadHydration(result);

      act(() => {
        result.current.addOptimisticReviewEntry("Review changes against main");
      });
      expect(result.current.entries).toHaveLength(1);
      const emitReview = (type: "enteredReviewMode" | "exitedReviewMode") => {
        agentEventHandler?.({
          backend: "codex",
          notification: {
            method: "item/completed",
            params: {
              threadId: "thread-1",
              turnId: "review-turn",
              item: {
                id: type,
                type,
                createdAt: type === "enteredReviewMode" ? 2_000 : 3_000,
                review: type === "enteredReviewMode"
                  ? "Review changes against main"
                  : "No findings.",
              },
            },
          },
        });
      };
      act(() => emitReview("enteredReviewMode"));
      expect(result.current.entries.map((entry) => entry.id)).toEqual([
        "enteredReviewMode",
      ]);

      // The live notification has replaced the optimistic placeholder, but
      // thread/read has not caught up. Repeated reads must not erase the card.
      for (let refresh = 0; refresh < 2; refresh += 1) {
        await act(async () => { await result.current.reload(); });
        expect(result.current.entries.map((entry) => entry.id)).toEqual([
          "enteredReviewMode",
        ]);
      }

      // A running review can appear in one snapshot and be absent from the
      // next (for example after switching away and reloading the thread).
      // Seeing it once must not retire the live start marker permanently.
      hydratedEntries = result.current.entries;
      await act(async () => { await result.current.reload(); });
      expect(result.current.entries.map((entry) => entry.id)).toEqual([
        "enteredReviewMode",
      ]);
      rerender({ thread: buildThread({ id: "thread-2", updatedAt: 1_000 }) });
      await waitForThreadHydration(result, "thread-2");
      expect(result.current.entries).toEqual([]);
      hydratedEntries = [];
      rerender({ thread: buildThread({ id: "thread-1", updatedAt: 2_000 }) });
      await act(async () => { await result.current.reload(); });
      await waitFor(() => {
        expect(result.current.response?.threadId).toBe("thread-1");
        expect(result.current.response?.replay.entries).toEqual([]);
      });
      expect(result.current.entries.map((entry) => entry.id)).toEqual([
        "enteredReviewMode",
      ]);

      act(() => emitReview("exitedReviewMode"));
      const liveEntries = result.current.entries;
      expect(liveEntries.map((entry) => entry.id)).toEqual([
        "enteredReviewMode", "exitedReviewMode",
      ]);
      act(() => {
        agentEventHandler?.({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-1",
              turnId: "review-turn",
              turn: { id: "review-turn", status: "completed", output: [] },
            },
          },
        });
      });
      await act(async () => { await result.current.reload(); });
      expect(result.current.entries.map((entry) => entry.id)).toEqual([
        "enteredReviewMode", "exitedReviewMode",
      ]);
      expect(result.current.threadBusy).toBe(false);

      // Authoritative replay can use different IDs. It must supersede the
      // retained live entries without leaving duplicate or stale cards.
      hydratedEntries = liveEntries.map((entry) => ({
        ...entry,
        id: `hydrated-${entry.id}`,
        turn: { id: "review-turn", status: "completed" },
      }));
      await act(async () => { await result.current.reload(); });
      expect(result.current.entries.map((entry) => entry.id)).toEqual([
        "hydrated-enteredReviewMode", "hydrated-exitedReviewMode",
      ]);
      expect(result.current.entries.every((entry) =>
        entry.turn?.status === "completed"
      )).toBe(true);

      // Once terminal replay acknowledges the cards, the fallback is retired.
      hydratedEntries = [];
      await act(async () => { await result.current.reload(); });
      expect(result.current.entries).toEqual([]);
    },
  );

  it("keeps a snapshot-only running review header through lagging reads until terminal replay acknowledges it", async () => {
    let hydratedEntries: AppServerThreadEntry[] = [];
    const desktopApi: DesktopApi = {
      readThread: async () => readThreadResponse({
        entries: hydratedEntries,
        hasPreviousPage: false,
      }),
    };
    const thread = buildThread({ id: "thread-1", updatedAt: 1_000 });
    const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
    await waitForThreadHydration(result);

    let placeholderId!: string;
    act(() => {
      placeholderId = result.current.addOptimisticReviewEntry("Review changes against main");
    });
    const header: AppServerThreadReviewEntry = {
      id: "owner-start",
      type: "review",
      review: "Review changes against main at 2b6d941ea0",
      displayText: "Review changes against main at 2b6d941ea0",
      context: { workspacePath: "/repo/example", headCommit: "2b6d941ea0" },
      reviewer: { backend: "codex", model: "sample-reviewer" },
      turn: { id: "review-turn", status: "in_progress" },
    };
    const reloadWith = async (entries: AppServerThreadEntry[]) => {
      hydratedEntries = entries;
      await act(async () => { await result.current.reload(); });
    };

    await reloadWith([header]);
    act(() => result.current.bindOptimisticReviewEntryToTurn(placeholderId, "review-turn"));
    expect(result.current.entries).toMatchObject([header]);

    // The receipt identifies this start, but the running read can regress.
    // Keep the owner's row and provenance available until a terminal read.
    await reloadWith([]);
    expect(result.current.entries).toMatchObject([header]);
    await reloadWith([header]);
    await reloadWith([]);
    expect(result.current.entries).toMatchObject([header]);

    const settledHeader: AppServerThreadReviewEntry = {
      ...header, id: "settled-start", turn: { id: "review-turn", status: "completed" },
    };
    await reloadWith([settledHeader]);
    expect(result.current.entries).toMatchObject([settledHeader]);
    await reloadWith([]);
    expect(result.current.entries).toEqual([]);
  });

  it("keeps the review start marker when only the final review item arrives live", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventHandler = listener;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    const finalReviewCreatedAt = Date.now() + 1_000;
    act(() => {
      result.current.addOptimisticReviewEntry("Review changes against main");
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-review-1",
            item: {
              id: "turn-review-1-item",
              type: "exitedReviewMode",
              review: "No findings. Ready to merge.",
              createdAt: finalReviewCreatedAt,
              data: {
                reviewOutput: {
                  findings: [],
                  overall_correctness: "patch is correct",
                  overall_explanation: "No findings. Ready to merge.",
                  overall_confidence_score: 0.92,
                },
              },
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(
        result.current.entries.map((entry) =>
          entry.type === "review" ? entry.review : entry.type
        )
      ).toEqual([
        "Review changes against main",
        "No findings. Ready to merge.",
      ]);
    });
    expect(result.current.entries[1]).toMatchObject({
      type: "review",
      id: "turn-review-1-item",
      createdAt: finalReviewCreatedAt,
    });
  });

  it.each([
    { baseBranch: "origin/main" },
    { reviewedTree: "d".repeat(40) },
  ])("carries the review's frozen workspace and pull request onto the entry (%o)", async (scope) => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventHandler = listener;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-review-2",
            item: {
              id: "turn-review-2-item",
              type: "exitedReviewMode",
              review: "One finding.",
              data: {
                reviewer: { backend: "codex", model: "gpt-5.6-sol" },
                // The registry freezes this onto the live item beside
                // `reviewer`; dropping it here is what once made the
                // provenance row invisible on the native review path.
                context: {
                  workspacePath: "/Users/dev/pwrdrvr/PwrAgent",
                  projectLabel: "PwrAgent",
                  gitBranch: "fix/dock-icon",
                  ...scope,
                  pullRequest: {
                    provider: "github.com",
                    org: "pwrdrvr",
                    repo: "PwrAgent",
                    number: 1918,
                    baseRefName: "main",
                    url: "https://github.com/pwrdrvr/PwrAgent/pull/1918",
                  },
                },
              },
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(result.current.entries).toHaveLength(1);
    });
    expect(result.current.entries[0]).toMatchObject({
      type: "review",
      context: {
        workspacePath: "/Users/dev/pwrdrvr/PwrAgent",
        projectLabel: "PwrAgent",
        gitBranch: "fix/dock-icon",
        ...scope,
        pullRequest: {
          number: 1918,
          baseRefName: "main",
        },
      },
      reviewer: { backend: "codex", model: "gpt-5.6-sol" },
    });
  });

  it("replaces a settled placeholder when a native header arrives late without a turn ID or timestamp", async () => {
    let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        emit = listener;
        return () => undefined;
      },
      readThread: async () => readThreadResponse({ entries: [], hasPreviousPage: false }),
    };
    const thread = buildThread({ id: "thread-1", updatedAt: 1_000 });
    const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
    await waitForThreadHydration(result);

    const review = "Review changes against main";
    const turnId = "native-review";
    const now = vi.spyOn(Date, "now").mockReturnValue(1_790_000_000_000);
    try {
      await act(async () => {
        const id = result.current.addOptimisticReviewEntry(review);
        result.current.bindOptimisticReviewEntryToTurn(id, turnId);
        result.current.setActiveTurnId(turnId);
        emit({ backend: "codex", notification: { method: "turn/completed", params: {
          threadId: thread.id, turnId,
          turn: { id: turnId, status: "completed", completedAt: Date.now(), output: [] },
        } } });
      });
      expect(result.current.entries).toMatchObject([{ turn: { id: turnId, status: "completed" } }]);

      // This native item has only a thread ID. Its arrival time is newer
      // than completion, but the same header still replaces the local copy.
      now.mockReturnValue(1_790_000_000_001);
      await act(async () => {
        emit({ backend: "codex", notification: { method: "item/completed", params: {
          threadId: thread.id,
          item: { id: "owner-start", type: "enteredReviewMode", review },
        } } });
      });
      expect(result.current.entries).toMatchObject([{ id: "owner-start", displayText: review }]);
    } finally {
      now.mockRestore();
    }
  });

  it.each([false, true])("retains all pinned PR commits on a live inline scope card (bound placeholder: %s)", async (bindPlaceholder) => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const snapshot = {
      pullRequest: { provider: "github.com", org: "pwrdrvr", repo: "PwrAgent", number: 1918, url: "https://github.com/pwrdrvr/PwrAgent/pull/1918" },
      baseCommit: "c".repeat(40), headCommit: "b".repeat(40), mergeBaseCommit: "a".repeat(40), capturedAt: 1,
    };
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventHandler = listener;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    const review = `Review ${snapshot.pullRequest.url}`;
    if (bindPlaceholder) {
      act(() => {
        const placeholderId = result.current.addOptimisticReviewEntry(review);
        result.current.bindOptimisticReviewEntryToTurn(placeholderId, "native-review");
      });
    }

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            item: {
              id: "turn-review-2-item",
              type: "enteredReviewMode",
              review,
              createdAt: Date.now() + 1_000,
              data: {
                reviewer: { backend: "codex", model: "gpt-5.6-sol" },
                // The registry freezes this onto the live item beside
                // `reviewer`; dropping it here is what once made the
                // provenance row invisible on the native review path.
                context: {
                  headCommit: snapshot.headCommit, baseCommit: snapshot.mergeBaseCommit, pullRequestSnapshot: snapshot,
                  workspacePath: "/Users/dev/pwrdrvr/PwrAgent",
                  projectLabel: "PwrAgent",
                  gitBranch: "fix/dock-icon",
                  baseBranch: "origin/main",
                  pullRequest: {
                    provider: "github.com",
                    org: "pwrdrvr",
                    repo: "PwrAgent",
                    number: 1918,
                    baseRefName: "main",
                    url: "https://github.com/pwrdrvr/PwrAgent/pull/1918",
                  },
                },
              },
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(result.current.entries).toHaveLength(1);
    });
    expect(result.current.entries[0]).toMatchObject({
      type: "review",
      id: "turn-review-2-item",
      context: {
        headCommit: snapshot.headCommit, baseCommit: snapshot.mergeBaseCommit, pullRequestSnapshot: snapshot,
        workspacePath: "/Users/dev/pwrdrvr/PwrAgent",
        projectLabel: "PwrAgent",
        gitBranch: "fix/dock-icon",
        baseBranch: "origin/main",
        pullRequest: {
          number: 1918,
          baseRefName: "main",
        },
      },
      reviewer: { backend: "codex", model: "gpt-5.6-sol" },
    });
    expect(result.current.entries[0].turn).toBeUndefined();
  });

  it.each([
    ["semantic review match", "review-start-live"],
    ["exact item-ID replacement", "review-start"],
  ])("does not drop replay provenance during a %s", async (_case, liveItemId) => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const context = {
      workspacePath: "/Users/dev/pwrdrvr/PwrAgent",
      projectLabel: "PwrAgent",
      gitBranch: "fix/dock-icon",
      baseBranch: "origin/main",
      pullRequest: {
        provider: "github.com",
        org: "pwrdrvr",
        repo: "PwrAgent",
        number: 1918,
        url: "https://github.com/pwrdrvr/PwrAgent/pull/1918",
      },
    };
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventHandler = listener;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [
            {
              type: "review",
              id: "review-start",
              review: "Review changes against origin/main",
              displayText: "Review changes against origin/main",
              context,
              turn: {
                id: "turn-review",
                status: "in_progress",
              },
            },
          ],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );
    await waitForThreadHydration(result);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-review",
            item: {
              id: liveItemId,
              type: "enteredReviewMode",
              review: "Review changes against origin/main",
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(result.current.entries).toHaveLength(1);
      expect(result.current.entries[0]).toMatchObject({
        type: "review",
        context,
      });
    });
  });

  it("keeps a checked branch that carried no pull request distinguishable", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventHandler = listener;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-review-3",
            item: {
              id: "turn-review-3-item",
              type: "exitedReviewMode",
              review: "No findings.",
              data: {
                context: {
                  workspacePath: "/Users/dev/pwrdrvr/PwrAgent",
                  gitBranch: "main",
                  // An answer, not a gap: the card says so out loud.
                  pullRequest: null,
                },
              },
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(result.current.entries).toHaveLength(1);
    });
    const entry = result.current.entries[0];
    expect(entry.type === "review" && entry.context?.pullRequest).toBeNull();
  });

  it("keeps every pull request a live review of several named", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventHandler = listener;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "claude",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };
    const pr = (number: number) => ({
      provider: "github.com",
      org: "pwrdrvr",
      repo: "PwrAgent",
      number,
      url: `https://github.com/pwrdrvr/PwrAgent/pull/${number}`,
    });

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-review-4",
            item: {
              id: "review-several",
              type: "exitedReviewMode",
              review: "No findings.",
              data: {
                context: {
                  workspacePath: "/Users/dev/pwrdrvr/PwrAgent",
                  pullRequest: pr(2947),
                  pullRequests: [pr(2947), { number: "bad" }, pr(2948)],
                },
              },
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(result.current.entries).toHaveLength(1);
    });
    const entry = result.current.entries[0];
    expect(entry.type === "review"
      && entry.context?.pullRequests?.map((reviewed) => reviewed.number))
      .toEqual([2947, 2948]);
  });

  it.each([
    ["Review changes against main", "Review changes against main"],
    [`Review ${pullRequestReviewUrl}`, pullRequestReviewPrompt],
  ])("reconciles %s and keeps its review turn active when a separate turn/started arrives", async (displayText, reviewPrompt) => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      result.current.addOptimisticReviewEntry(displayText);
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-review",
            item: {
              id: "turn-review-entered",
              type: "enteredReviewMode",
              review: reviewPrompt,
            },
          },
        },
      });
    });

    expect(result.current.entries.filter((entry) => entry.type === "review")).toEqual([
      expect.objectContaining({ id: "turn-review-entered", displayText }),
    ]);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-stray",
            turn: {
              id: "turn-stray",
              status: "inProgress",
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-review",
            item: {
              id: "turn-review-exited",
              type: "exitedReviewMode",
              review: "No findings.",
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-review",
            turn: {
              id: "turn-review",
              status: "completed",
              output: [],
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(result.current.activeTurnId).toBeUndefined();
      expect(result.current.pendingStatusText).toBeUndefined();
      expect(result.current.threadBusy).toBe(false);
      expect(
        result.current.entries.filter((entry) => entry.type === "review")
      ).toHaveLength(2);
      expect(
        result.current.entries.some((entry) => entry.id.startsWith("optimistic-review-"))
      ).toBe(false);
    });
  });

  it.each([
    ["turn-started-first", "pullRequest"],
    ["prompt-before-turn-started", "pullRequest"],
    ["item-root-turn-id-without-turn-started", "branch"],
  ] as const)("hides live split-turn Codex review prompts (%s, %s)", async (mode, target) => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const reviewPrompt = target === "pullRequest"
      ? pullRequestReviewPrompt
      : "Review the code changes against the base branch 'origin/main'. Run git diff abc123 to inspect the changes relative to origin/main. Provide prioritized, actionable findings.";
    const displayText = target === "pullRequest"
      ? `Review ${pullRequestReviewUrl}`
      : "Review changes against origin/main";

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-split-review", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result, "thread-split-review");

    const emitEntered = () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-split-review",
            turnId: "turn-outer",
            item: {
              id: "item-entered",
              type: "enteredReviewMode",
              review: target === "pullRequest" ? reviewPrompt : "changes against 'origin/main'",
            },
          },
        },
      });
    };
    const emitInnerStarted = () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-split-review",
            turnId: "turn-inner",
            turn: {
              id: "turn-inner",
              rootTurnId: "turn-outer",
              status: "inProgress",
            },
          },
        },
      });
    };
    const emitInnerPrompt = (withParamRoot: boolean) => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-split-review",
            turnId: "turn-inner",
            ...(withParamRoot ? { rootTurnId: "turn-outer" } : {}),
            item: {
              id: "item-inner-prompt",
              type: "userMessage",
              content: [{ type: "text", text: reviewPrompt }],
            },
          },
        },
      });
    };

    act(() => {
      result.current.addOptimisticReviewEntry(displayText);
      emitEntered();
      if (mode === "turn-started-first") {
        emitInnerStarted();
        emitInnerPrompt(false);
      } else if (mode === "prompt-before-turn-started") {
        emitInnerPrompt(false);
        emitInnerStarted();
      } else {
        emitInnerPrompt(true);
      }
    });

    expect(result.current.entries.filter((entry) => entry.type === "review")).toEqual([
      expect.objectContaining({ id: "item-entered", displayText }),
    ]);
    expect(result.current.entries.some((entry) => entry.id === "item-inner-prompt")).toBe(false);
    expect(result.current.messages.some((message) => message.id === "item-inner-prompt")).toBe(false);

    // Completing the inner turn without repeating rootTurnId must keep the prompt hidden.
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-split-review",
            turnId: "turn-inner",
            turn: {
              id: "turn-inner",
              status: "interrupted",
              output: [],
            },
          },
        },
      });
    });

    expect(result.current.entries.some((entry) => entry.id === "item-inner-prompt")).toBe(false);
    expect(result.current.messages.some((message) => message.id === "item-inner-prompt")).toBe(false);
  });

  it("backfills an already-rendered inner review prompt when thread/subAgents/updated delivers correlation", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-split-race", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result, "thread-split-race");

    // Inner turn events arrive before review/start resolves, so neither carries rootTurnId.
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-split-race",
            turnId: "turn-outer",
            item: {
              id: "item-entered",
              type: "enteredReviewMode",
              review: pullRequestReviewPrompt,
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-split-race",
            turnId: "turn-inner",
            turn: { id: "turn-inner", status: "inProgress" },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-split-race",
            turnId: "turn-inner",
            item: {
              id: "item-inner-prompt",
              type: "userMessage",
              content: [{ type: "text", text: pullRequestReviewPrompt }],
            },
          },
        },
      });
    });

    // Once startReview resolves, thread/subAgents/updated delivers the inner -> outer correlation.
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/subAgents/updated",
          params: {
            threadId: "thread-split-race",
            correlatedTurn: {
              turnId: "turn-inner",
              rootTurnId: "turn-outer",
            },
          },
        },
      });
    });

    expect(result.current.entries.some((entry) => entry.id === "item-inner-prompt")).toBe(false);
    expect(result.current.messages.some((message) => message.id === "item-inner-prompt")).toBe(false);

    // Completing turn-inner without rootTurnId keeps the backfilled prompt hidden.
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-split-race",
            turnId: "turn-inner",
            turn: { id: "turn-inner", status: "interrupted", output: [] },
          },
        },
      });
    });

    expect(result.current.entries.some((entry) => entry.id === "item-inner-prompt")).toBe(false);
    expect(result.current.messages.some((message) => message.id === "item-inner-prompt")).toBe(false);
  });

  it("prefers known string rootTurnId over explicit null across backfill, hydration carry-forward, and item updates", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    let readCount = 0;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => {
        readCount += 1;
        if (readCount === 1) {
          return {
            backend: backend ?? "codex",
            fetchedAt: Date.now(),
            threadId,
            threadStatus: "active",
            replay: {
              entries: [
                {
                  type: "review",
                  id: "item-entered",
                  review: pullRequestReviewPrompt,
                  displayText: `Review ${pullRequestReviewUrl}`,
                  turn: { id: "turn-outer", status: "in_progress" },
                  createdAt: 1_000,
                },
                {
                  type: "message",
                  id: "item-hydrated-null",
                  role: "user",
                  text: pullRequestReviewPrompt,
                  turn: { id: "turn-inner-1", rootTurnId: null, status: "in_progress" },
                  createdAt: 1_001,
                },
              ],
              messages: [
                {
                  id: "item-hydrated-null",
                  role: "user",
                  text: pullRequestReviewPrompt,
                  turn: { id: "turn-inner-1", rootTurnId: null, status: "in_progress" },
                  createdAt: 1_001,
                },
              ],
              pagination: { supportsPagination: false, hasPreviousPage: false },
            },
          };
        }
        // Second read simulates a mid-review replay that still reports rootTurnId: null.
        return {
          backend: backend ?? "codex",
          fetchedAt: Date.now(),
          threadId,
          threadStatus: "active",
          replay: {
            entries: [
              {
                type: "review",
                id: "item-entered",
                review: pullRequestReviewPrompt,
                displayText: `Review ${pullRequestReviewUrl}`,
                turn: { id: "turn-outer", status: "in_progress" },
                createdAt: 1_000,
              },
              {
                type: "message",
                id: "item-hydrated-null",
                role: "user",
                text: pullRequestReviewPrompt,
                turn: { id: "turn-inner-1", rootTurnId: null, status: "in_progress" },
                createdAt: 1_001,
              },
              {
                type: "message",
                id: "item-live-null",
                role: "user",
                text: pullRequestReviewPrompt,
                turn: { id: "turn-inner-1", rootTurnId: null, status: "in_progress" },
                createdAt: 1_002,
              },
            ],
            messages: [
              {
                id: "item-hydrated-null",
                role: "user",
                text: pullRequestReviewPrompt,
                turn: { id: "turn-inner-1", rootTurnId: null, status: "in_progress" },
                createdAt: 1_001,
              },
              {
                id: "item-live-null",
                role: "user",
                text: pullRequestReviewPrompt,
                turn: { id: "turn-inner-1", rootTurnId: null, status: "in_progress" },
                createdAt: 1_002,
              },
            ],
            pagination: { supportsPagination: false, hasPreviousPage: false },
          },
        };
      },
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-null-root", updatedAt: 1_000 }),
      }),
    );

    await waitForThreadHydration(result, "thread-null-root");

    // 1. turn/started with string rootTurnId backfills the entry hydrated with rootTurnId: null.
    // 2. Subsequent item/completed with explicit rootTurnId: null still inherits the known string rootTurnId.
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-null-root",
            turnId: "turn-inner-1",
            turn: { id: "turn-inner-1", rootTurnId: "turn-outer", status: "inProgress" },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-null-root",
            turnId: "turn-inner-1",
            rootTurnId: null,
            item: {
              id: "item-live-null",
              type: "userMessage",
              content: [{ type: "text", text: pullRequestReviewPrompt }],
            },
          },
        },
      });
    });

    expect(result.current.entries.some((entry) => entry.id === "item-hydrated-null")).toBe(false);
    expect(result.current.entries.some((entry) => entry.id === "item-live-null")).toBe(false);

    // 3. Mid-review hydration returning rootTurnId: null carries forward the live string rootTurnId.
    act(() => {
      result.current.reload();
    });
    await waitFor(() => {
      expect(readCount).toBe(2);
    });

    expect(result.current.entries.some((entry) => entry.id === "item-hydrated-null")).toBe(false);
    expect(result.current.entries.some((entry) => entry.id === "item-live-null")).toBe(false);
  });

  it("keeps a live review authoritative across a transient idle hydration", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    let resolveReadThread:
      | ((response: AppServerReadThreadResponse) => void)
      | undefined;
    const readThread = vi.fn(
      async () =>
        await new Promise<AppServerReadThreadResponse>((resolve) => {
          resolveReadThread = resolve;
        })
    );
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(1);
      expect(agentEventHandler).toBeDefined();
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-review",
            item: {
              id: "turn-review-entered",
              type: "enteredReviewMode",
              review: "Review changes against main",
            },
          },
        },
      });
    });

    expect(result.current.activeTurnId).toBe("turn-review");
    expect(result.current.threadBusy).toBe(true);

    await act(async () => {
      resolveReadThread?.({
        backend: "codex",
        fetchedAt: Date.now(),
        threadId: "thread-1",
        threadStatus: "idle",
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      });
      await Promise.resolve();
    });

    expect(result.current.activeTurnId).toBe("turn-review");
    expect(result.current.threadBusy).toBe(true);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-stray",
            turn: {
              id: "turn-stray",
              status: "inProgress",
            },
          },
        },
      });
    });

    expect(result.current.activeTurnId).toBe("turn-review");

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/failed",
          params: {
            threadId: "thread-1",
            turnId: "turn-review",
            turn: {
              id: "turn-review",
              status: "failed",
              error: {
                message: "Selected model is at capacity. Please try a different model.",
              },
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(result.current.activeTurnId).toBeUndefined();
      expect(result.current.pendingStatusText).toBeUndefined();
      expect(result.current.threadBusy).toBe(false);
      expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();
    });
  });

  it("seeds launchpad review turns before stray turn starts arrive", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: {
          ...buildThread({ id: "thread-1", updatedAt: 1_000 }),
          optimisticActiveTurn: {
            id: "turn-review",
            statusText: "Reviewing",
            startedAt: 1_500,
            reviewDisplayText: "Review changes against main",
          },
        },
      })
    );

    await waitFor(() => {
      expect(result.current.activeTurnId).toBe("turn-review");
      expect(result.current.pendingStatusText).toBe("Reviewing");
      expect(result.current.entries).toEqual([
        expect.objectContaining({
          type: "review",
          review: "Review changes against main",
          turn: expect.objectContaining({
            id: "turn-review",
            status: "in_progress",
          }),
        }),
      ]);
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: "thread-1",
            turnId: "turn-review",
            itemId: "call-1",
            requestId: "approval-1",
            reason: "Network access is required.",
            command: "npm view dive",
          },
        },
      });
    });

    await waitFor(() => {
      expect(result.current.activeTurnId).toBe("turn-review");
      expect(result.current.pendingStatusText).toBe("Waiting for approval");
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-stray",
            turn: {
              id: "turn-stray",
              status: "inProgress",
            },
          },
        },
      });
    });

    expect(result.current.activeTurnId).toBe("turn-review");

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-review",
            turn: {
              id: "turn-review",
              status: "completed",
              output: [],
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(result.current.activeTurnId).toBeUndefined();
      expect(result.current.pendingStatusText).toBeUndefined();
    });
  });

  it("repairs a stray launchpad start when optimistic review metadata arrives after events", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result, rerender } = renderHook(
      ({ includeOptimisticReview }: { includeOptimisticReview: boolean }) =>
        useThreadSessionState({
          desktopApi,
          thread: {
            ...buildThread({ id: "thread-1", updatedAt: 1_000 }),
            ...(includeOptimisticReview
              ? {
                  optimisticActiveTurn: {
                    id: "turn-review",
                    statusText: "Reviewing",
                    startedAt: 1_500,
                    reviewDisplayText: "Review changes against main",
                  },
                }
              : {}),
          },
        }),
      { initialProps: { includeOptimisticReview: false } }
    );

    await waitForThreadHydration(result);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-stray",
            turn: {
              id: "turn-stray",
              status: "inProgress",
            },
          },
        },
      });
    });

    expect(result.current.activeTurnId).toBe("turn-stray");

    rerender({ includeOptimisticReview: true });

    await waitFor(() => {
      expect(result.current.activeTurnId).toBe("turn-review");
      expect(result.current.pendingStatusText).toBe("Reviewing");
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-review",
            turn: {
              id: "turn-review",
              status: "completed",
              output: [],
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(result.current.activeTurnId).toBeUndefined();
      expect(result.current.pendingStatusText).toBeUndefined();
    });
  });

  it("does not reseed a launchpad active turn after idle hydration clears it", async () => {
    const readThread = vi.fn(async ({ backend, threadId }) => ({
      backend: backend ?? "codex",
      fetchedAt: Date.now(),
      threadId,
      threadStatus: "idle" as const,
      replay: {
        entries: [
          {
            type: "review" as const,
            id: "review-1",
            review: "Code review",
            displayText: "Code review",
            createdAt: 2_000,
            turn: {
              id: "turn-review",
              status: "completed" as const,
              startedAt: 1_500,
              completedAt: 2_500,
            },
          },
        ],
        messages: [],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
    }));
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const optimisticThread = {
      ...buildThread({ id: "thread-1", updatedAt: 1_000 }),
      optimisticActiveTurn: {
        id: "turn-review",
        statusText: "Reviewing",
        startedAt: 1_500,
        reviewDisplayText: "Review changes against main",
      },
    };

    const { result, rerender } = renderHook(
      ({ currentThread }) =>
        useThreadSessionState({
          desktopApi,
          thread: currentThread,
        }),
      {
        initialProps: {
          currentThread: optimisticThread,
        },
      }
    );

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(result.current.activeTurnId).toBeUndefined();
      expect(result.current.pendingStatusText).toBeUndefined();
    });

    rerender({ currentThread: { ...optimisticThread } });
    await flushReactUpdates();

    expect(result.current.activeTurnId).toBeUndefined();
    expect(result.current.pendingStatusText).toBeUndefined();
    expect(result.current.threadBusy).toBe(false);
  });

  it("keeps a review turn active when idle hydration contains its in-progress review entry", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const readThread = vi.fn(async ({ backend, threadId }) => ({
      backend: backend ?? "codex",
      fetchedAt: Date.now(),
      threadId,
      threadStatus: "idle" as const,
      replay: {
        entries: [
          {
            type: "review" as const,
            id: "review-entered",
            review: "Review changes against main",
            displayText: "Review changes against main",
            createdAt: 2_000,
            turn: {
              id: "turn-review",
              status: "in_progress" as const,
              startedAt: 1_500,
            },
          },
        ],
        messages: [],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
    }));
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: {
          ...buildThread({ id: "thread-1", updatedAt: 1_000 }),
          optimisticActiveTurn: {
            id: "turn-review",
            statusText: "Reviewing",
            startedAt: 1_500,
            reviewDisplayText: "Review changes against main",
          },
        },
      })
    );

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(result.current.activeTurnId).toBe("turn-review");
      expect(result.current.pendingStatusText).toBe("Reviewing");
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-sibling",
            turn: {
              id: "turn-sibling",
              status: "inProgress",
            },
          },
        },
      });
    });

    expect(result.current.activeTurnId).toBe("turn-review");

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-review",
            item: {
              id: "review-exited",
              type: "exitedReviewMode",
              review: "No findings.",
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-review",
            turn: {
              id: "turn-review",
              status: "completed",
              output: [],
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(result.current.activeTurnId).toBeUndefined();
      expect(result.current.pendingStatusText).toBeUndefined();
      expect(result.current.threadBusy).toBe(false);
    });
  });

  it("deduplicates Slack-started review markers by authoritative turn id", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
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
      }),
    };
    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );
    await waitForThreadHydration(result);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-review",
            item: {
              id: "review-start-live",
              type: "enteredReviewMode",
              review: "Review current changes",
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-review",
            item: {
              id: "review-start-hydrated",
              type: "enteredReviewMode",
              review: "Code review started",
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(result.current.entries.filter((entry) =>
        entry.type === "review" && entry.turn?.status === "in_progress"
      )).toHaveLength(1);
    });
  });

  it("does not reconcile historical review starts with a newer turn sharing the same label", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const reviewStartEntry = (reviewNumber: number): AppServerThreadEntry => ({
      type: "review",
      id: `review-start-${reviewNumber}`,
      review: "changes against 'origin/main'",
      displayText: "Review changes against origin/main",
      turn: {
        id: `review-turn-${reviewNumber}`,
        status: "completed",
        completedAt: reviewNumber * 1_000 + 200,
      },
    });
    const reviewResultEntry = (reviewNumber: number): AppServerThreadEntry => ({
      type: "review",
      id: `review-result-${reviewNumber}`,
      review: `${["First", "Second", "Third"][reviewNumber - 1]} review result`,
      createdAt: reviewNumber * 1_000 + 200,
      turn: {
        id: `review-turn-${reviewNumber}`,
        status: "completed",
        completedAt: reviewNumber * 1_000 + 200,
      },
    });
    const historicalEntries: AppServerThreadEntry[] = [
      messageEntry({
        createdAt: 1_000,
        id: "before-review-1",
        text: "Before review one",
      }),
      reviewStartEntry(1),
      reviewResultEntry(1),
      messageEntry({
        createdAt: 2_000,
        id: "before-review-2",
        text: "Before review two",
      }),
      reviewStartEntry(2),
      reviewResultEntry(2),
      messageEntry({
        createdAt: 3_000,
        id: "before-review-3",
        text: "Before review three",
      }),
    ];
    const hydratedLatestEntries: AppServerThreadEntry[] = [
      ...historicalEntries,
      reviewStartEntry(3),
      reviewResultEntry(3),
    ];
    let responseEntries = historicalEntries;
    const readThread = vi.fn(async () =>
      readThreadResponse({
        entries: responseEntries,
        hasPreviousPage: false,
        supportsPagination: false,
      })
    );
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread,
    };
    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );
    await waitForThreadHydration(result);

    act(() => {
      result.current.addOptimisticReviewEntry(
        "Review changes against origin/main",
      );
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "review-turn-3",
            item: {
              id: "review-start-3",
              type: "enteredReviewMode",
              review: "changes against 'origin/main'",
              createdAt: 3_100,
            },
          },
        },
      });
    });

    responseEntries = hydratedLatestEntries;
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "review-turn-3",
            item: {
              id: "review-result-3",
              type: "exitedReviewMode",
              review: "Third review result",
              createdAt: 3_200,
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "review-turn-3",
            turn: {
              id: "review-turn-3",
              status: "completed",
              completedAt: 3_200,
              output: [],
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(readThread.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(result.current.entries.map((entry) => entry.id)).toEqual(
        hydratedLatestEntries.map((entry) => entry.id),
      );
    });
    expect(
      result.current.entries
        .filter((entry) => entry.type === "review" && entry.displayText)
        .map((entry) => ({
          createdAt: entry.createdAt,
          id: entry.id,
          turnId: entry.turn?.id,
        })),
    ).toEqual([
      {
        createdAt: undefined,
        id: "review-start-1",
        turnId: "review-turn-1",
      },
      {
        createdAt: undefined,
        id: "review-start-2",
        turnId: "review-turn-2",
      },
      {
        createdAt: 3_100_000,
        id: "review-start-3",
        turnId: "review-turn-3",
      },
    ]);
  });

  it("does not clear a just-started review from a racing idle hydration", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    let resolveRead:
      | ((response: AppServerReadThreadResponse) => void)
      | undefined;
    const readThread = vi.fn(() => new Promise<AppServerReadThreadResponse>((resolve) => {
      resolveRead = resolve;
    }));
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread,
    };
    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );
    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(1);
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-review",
            item: {
              id: "review-start",
              type: "enteredReviewMode",
              review: "Review current changes",
            },
          },
        },
      });
      resolveRead?.({
        backend: "codex",
        fetchedAt: Date.now(),
        threadId: "thread-1",
        threadStatus: "idle",
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      });
    });

    await waitFor(() => {
      expect(result.current.activeTurnId).toBe("turn-review");
      expect(result.current.threadBusy).toBe(true);
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/failed",
          params: {
            threadId: "thread-1",
            turnId: "turn-review",
            turn: {
              id: "turn-review",
              status: "failed",
              error: { message: "capacity exhausted" },
            },
          },
        },
      });
    });
    await waitFor(() => {
      expect(result.current.activeTurnId).toBeUndefined();
      expect(result.current.pendingStatusText).toBeUndefined();
      expect(result.current.threadBusy).toBe(false);
    });
  });

  it("rechecks an idle review after the own-update grace period", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    let resolveFirstRead:
      | ((response: AppServerReadThreadResponse) => void)
      | undefined;
    let readCount = 0;
    const idleResponse = (): AppServerReadThreadResponse => ({
      backend: "codex",
      fetchedAt: Date.now(),
      threadId: "thread-1",
      threadStatus: "idle",
      replay: {
        entries: [],
        messages: [],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
    });
    const readThread = vi.fn(() => {
      readCount += 1;
      if (readCount === 1) {
        return new Promise<AppServerReadThreadResponse>((resolve) => {
          resolveFirstRead = resolve;
        });
      }
      return Promise.resolve(idleResponse());
    });
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread,
    };
    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );
    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(1);
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-review",
            item: {
              id: "review-start",
              type: "enteredReviewMode",
              review: "Review current changes",
            },
          },
        },
      });
      resolveFirstRead?.(idleResponse());
    });

    await waitFor(() => {
      expect(result.current.activeTurnId).toBe("turn-review");
      expect(result.current.threadBusy).toBe(true);
    });
    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    }, { timeout: 2_500 });
    await waitFor(() => {
      expect(result.current.activeTurnId).toBeUndefined();
      expect(result.current.threadBusy).toBe(false);
    });
  });

  it("rechecks an idle optimistic review before clearing missed terminal state", async () => {
    let resolveFirstRead:
      | ((response: AppServerReadThreadResponse) => void)
      | undefined;
    let readCount = 0;
    const idleResponse = (): AppServerReadThreadResponse => ({
      backend: "codex",
      fetchedAt: Date.now(),
      threadId: "thread-1",
      threadStatus: "idle",
      replay: {
        entries: [],
        messages: [],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
    });
    const readThread = vi.fn(() => {
      readCount += 1;
      if (readCount === 1) {
        return new Promise<AppServerReadThreadResponse>((resolve) => {
          resolveFirstRead = resolve;
        });
      }
      return Promise.resolve(idleResponse());
    });
    const optimisticThread = {
      ...buildThread({ id: "thread-1", updatedAt: 1_000 }),
      optimisticActiveTurn: {
        id: "turn-review",
        statusText: "Reviewing",
        startedAt: Date.now(),
        reviewDisplayText: "Review changes against main",
      },
    };
    const { result, rerender } = renderHook(
      ({ currentThread }) =>
        useThreadSessionState({
          desktopApi: { readThread },
          thread: currentThread,
        }),
      {
        initialProps: {
          currentThread: optimisticThread,
        },
      }
    );

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(1);
      expect(result.current.activeTurnId).toBe("turn-review");
      expect(result.current.threadBusy).toBe(true);
    });

    act(() => {
      resolveFirstRead?.(idleResponse());
    });

    await waitFor(() => {
      expect(result.current.activeTurnId).toBe("turn-review");
      expect(result.current.threadBusy).toBe(true);
    });
    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    }, { timeout: 2_500 });
    await waitFor(() => {
      expect(result.current.activeTurnId).toBeUndefined();
      expect(result.current.pendingStatusText).toBeUndefined();
      expect(result.current.threadBusy).toBe(false);
    });

    rerender({ currentThread: { ...optimisticThread } });
    await flushReactUpdates();

    expect(result.current.activeTurnId).toBeUndefined();
    expect(result.current.threadBusy).toBe(false);
  });

  it("clears stale review thinking when idle hydration also contains a terminal review entry", async () => {
    const readThread = vi.fn(async ({ backend, threadId }) => ({
      backend: backend ?? "codex",
      fetchedAt: Date.now(),
      threadId,
      threadStatus: "idle" as const,
      replay: {
        entries: [
          {
            type: "review" as const,
            id: "review-entered",
            review: "Review changes against main",
            displayText: "Review changes against main",
            createdAt: 2_000,
            turn: {
              id: "turn-review",
              status: "in_progress" as const,
              startedAt: 1_500,
            },
          },
          {
            type: "review" as const,
            id: "review-exited",
            review: "No findings.",
            createdAt: 3_000,
            turn: {
              id: "turn-review",
              status: "completed" as const,
              startedAt: 1_500,
              completedAt: 3_000,
            },
          },
        ],
        messages: [],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
    }));
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: {
          ...buildThread({ id: "thread-1", updatedAt: 1_000 }),
          optimisticActiveTurn: {
            id: "turn-review",
            statusText: "Reviewing",
            startedAt: 1_500,
            reviewDisplayText: "Review changes against main",
          },
        },
      })
    );

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(result.current.activeTurnId).toBeUndefined();
      expect(result.current.pendingStatusText).toBeUndefined();
      expect(result.current.threadBusy).toBe(false);
    });
  });

  it("seeds launchpad active turns alongside optimistic user messages", async () => {
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: {
          ...buildThread({ id: "thread-1", updatedAt: 1_000 }),
          optimisticUserMessage: {
            text: "Start from launchpad",
            createdAt: 1_500,
          },
          optimisticActiveTurn: {
            id: "turn-1",
            statusText: "Thinking",
            startedAt: 1_500,
          },
        },
      })
    );

    await waitFor(() => {
      expect(result.current.activeTurnId).toBe("turn-1");
      expect(result.current.pendingStatusText).toBe("Thinking");
      expect(result.current.entries).toEqual([
        expect.objectContaining({
          type: "message",
          role: "user",
          text: "Start from launchpad",
        }),
      ]);
    });
  });

  it("stores context window usage from token usage notifications", async () => {
    let agentEventHandler: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: vi.fn(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(desktopApi.readThread).toHaveBeenCalled();
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            tokenUsage: {
              total: {
                totalTokens: 96_000,
              },
              modelContextWindow: 128_000,
            },
          },
        },
      });
    });

    expect(result.current.contextWindow).toEqual({
      cachedInputTokens: undefined,
      cumulativeCachedInputTokens: undefined,
      cumulativeInputTokens: undefined,
      cumulativeOutputTokens: undefined,
      cumulativeReasoningOutputTokens: undefined,
      cumulativeTotalTokens: undefined,
      inputTokens: undefined,
      modelContextWindow: 128_000,
      outputTokens: undefined,
      reasoningOutputTokens: undefined,
      remainingPercent: 25,
      remainingTokens: 32_000,
      totalTokens: 96_000,
      usedPercent: 75,
    });
  });

  it("adopts a changed replay contextWindow on Codex stream recovery and preserves newer racing tokenUsage updates", async () => {
    let agentEventHandler: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
    const pendingReads: Array<(usedTokens: number) => void> = [];
    const target = { scope: "remote" as const, instanceId: "owner-1" };
    const thread: NavigationThreadSummary = {
      ...buildThread({ id: "thread-1", updatedAt: 1_000 }),
      federation: {
        instanceLabel: "Owner",
        ref: { backend: "codex", threadId: "thread-1", target },
      },
    };
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: vi.fn(({ backend, threadId }) => new Promise<AppServerReadThreadResponse>((resolve) => {
        pendingReads.push((usedTokens) => {
          resolve({
            backend: backend ?? "codex",
            fetchedAt: Date.now(),
            threadId,
            replayRevision: `rev:${usedTokens}`,
            replay: {
              entries: [],
              messages: [],
              contextWindow: { usedTokens, modelContextWindow: 200_000 },
              pagination: { supportsPagination: false, hasPreviousPage: false },
            },
          });
        });
      })),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread,
      })
    );

    await waitFor(() => {
      expect(pendingReads).toHaveLength(1);
    });
    await act(async () => {
      pendingReads.shift()?.(40_000);
    });
    expect(result.current.contextWindow?.totalTokens).toBe(40_000);

    // Rich live Codex tokenUsage arrives with breakdown fields.
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        federationTarget: target,
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            tokenUsage: {
              last: { inputTokens: 45_000, outputTokens: 5_000, totalTokens: 50_000 },
              total: { totalTokens: 90_000 },
              modelContextWindow: 200_000,
            },
          },
        },
      });
    });
    expect(result.current.contextWindow?.totalTokens).toBe(50_000);
    expect(result.current.contextWindow?.inputTokens).toBe(45_000);

    // Stream recovery with unchanged fill preserves the richer live breakdown.
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        federationTarget: target,
        notification: {
          method: "federation/eventStream/changed",
          params: { instanceId: target.instanceId, epoch: "epoch-1" },
        },
      });
    });
    await waitFor(() => {
      expect(pendingReads).toHaveLength(1);
    });
    await act(async () => {
      pendingReads.shift()?.(50_000);
    });
    expect(result.current.contextWindow?.totalTokens).toBe(50_000);
    expect(result.current.contextWindow?.inputTokens).toBe(45_000);

    // Stream recovery with a changed fill adopts the recovered snapshot.
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        federationTarget: target,
        notification: {
          method: "federation/eventStream/changed",
          params: { instanceId: target.instanceId, epoch: "epoch-2" },
        },
      });
    });
    await waitFor(() => {
      expect(pendingReads).toHaveLength(1);
    });
    await act(async () => {
      pendingReads.shift()?.(80_000);
    });
    expect(result.current.contextWindow?.totalTokens).toBe(80_000);

    // A live Codex tokenUsage update racing an in-flight recovery read must win.
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        federationTarget: target,
        notification: {
          method: "federation/eventStream/changed",
          params: { instanceId: target.instanceId, epoch: "epoch-3" },
        },
      });
    });
    await waitFor(() => {
      expect(pendingReads).toHaveLength(1);
    });
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        federationTarget: target,
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            tokenUsage: {
              last: { inputTokens: 90_000, outputTokens: 10_000, totalTokens: 100_000 },
              total: { totalTokens: 190_000 },
              modelContextWindow: 200_000,
            },
          },
        },
      });
    });
    await act(async () => {
      pendingReads.shift()?.(85_000);
    });
    expect(result.current.contextWindow?.totalTokens).toBe(100_000);
    expect(result.current.contextWindow?.inputTokens).toBe(90_000);
  });

  it("does not resurrect a pre-compaction contextWindow when a stale readThread resolves after thread/compacted", async () => {
    let agentEventHandler: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
    const pendingReads: Array<(usedTokens?: number) => void> = [];
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: vi.fn(({ backend, threadId }) => new Promise<AppServerReadThreadResponse>((resolve) => {
        pendingReads.push((usedTokens) => {
          resolve({
            backend: backend ?? "codex",
            fetchedAt: Date.now(),
            threadId,
            replay: {
              entries: [],
              messages: [],
              ...(usedTokens !== undefined
                ? { contextWindow: { usedTokens, modelContextWindow: 200_000 } }
                : {}),
              pagination: { supportsPagination: false, hasPreviousPage: false },
            },
          });
        });
      })),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(pendingReads).toHaveLength(1);
    });

    // Compaction arrives while the initial pre-compaction readThread is still in flight.
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/compacted",
          params: { threadId: "thread-1", turnId: "turn-1" },
        },
      });
    });

    // The stale pre-compaction read resolves after thread/compacted and must not restore 180k.
    await act(async () => {
      pendingReads.shift()?.(180_000);
    });
    expect(result.current.contextWindow).toBeUndefined();
  });

  it("stores a fill-only context window without recording turn usage", async () => {
    // ACP usage_update (Kimi Code 2.0.0) reports only how full the window is.
    // It must light the same indicator Codex uses, and must not become a
    // usage record or seed the cumulative fields deriveTurnUsageBaseline reads.
    let agentEventHandler: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: vi.fn(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(desktopApi.readThread).toHaveBeenCalled();
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/contextWindow/updated",
          params: {
            threadId: "thread-1",
            usedTokens: 65_536,
            modelContextWindow: 262_144,
          },
        },
      });
    });

    expect(result.current.contextWindow).toEqual({
      modelContextWindow: 262_144,
      remainingPercent: 75,
      remainingTokens: 196_608,
      totalTokens: 65_536,
      usedPercent: 25,
    });
    expect(result.current.entries).toEqual([]);
  });

  it("derives context window usage from captured input and output token breakdowns", async () => {
    let agentEventHandler: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: vi.fn(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(desktopApi.readThread).toHaveBeenCalled();
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            tokenUsage: {
              total: {
                inputTokens: 1_200,
                outputTokens: 12,
              },
              modelContextWindow: 258_400,
            },
          },
        },
      });
    });

    expect(result.current.contextWindow).toEqual({
      cachedInputTokens: undefined,
      cumulativeCachedInputTokens: undefined,
      cumulativeInputTokens: undefined,
      cumulativeOutputTokens: undefined,
      cumulativeReasoningOutputTokens: undefined,
      cumulativeTotalTokens: undefined,
      inputTokens: 1_200,
      modelContextWindow: 258_400,
      outputTokens: 12,
      reasoningOutputTokens: undefined,
      remainingPercent: ((258_400 - 1_212) / 258_400) * 100,
      remainingTokens: 258_400 - 1_212,
      totalTokens: 1_212,
      usedPercent: (1_212 / 258_400) * 100,
    });
  });

  it("prefers last token usage over cumulative session usage for context fill", async () => {
    let agentEventHandler: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: vi.fn(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitFor(() => {
      expect(desktopApi.readThread).toHaveBeenCalled();
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            tokenUsage: {
              last_token_usage: {
                input_tokens: 20_663,
                cached_input_tokens: 20_352,
                output_tokens: 45,
                total_tokens: 20_708,
              },
              total_token_usage: {
                input_tokens: 41_267,
                cached_input_tokens: 23_808,
                output_tokens: 75,
                reasoning_output_tokens: 30,
                total_tokens: 41_342,
              },
              model_context_window: 258_400,
            },
          },
        },
      });
    });

    expect(result.current.contextWindow).toMatchObject({
      cachedInputTokens: 20_352,
      cumulativeCachedInputTokens: 23_808,
      cumulativeInputTokens: 41_267,
      cumulativeOutputTokens: 75,
      cumulativeReasoningOutputTokens: 30,
      cumulativeTotalTokens: 41_342,
      inputTokens: 20_663,
      modelContextWindow: 258_400,
      outputTokens: 45,
      totalTokens: 20_708,
      usedPercent: (20_708 / 258_400) * 100,
    });
  });

  it("keeps a live tool and ignores a late start acknowledgement for a completed turn", async () => {
    let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
    const logRendererDiagnostic = vi.fn(async () => undefined);
    const desktopApi: DesktopApi = {
      logRendererDiagnostic,
      onAgentEvent: (listener) => { emit = listener; return () => undefined; },
      readThread: vi.fn(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [], messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      })),
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi,
      thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
    }));
    await flushReactUpdates();
    await waitForThreadHydration(result);
    await act(async () => {
      emit({ backend: "codex", notification: { method: "turn/started", params: {
        threadId: "thread-1", turnId: "turn-1",
        turn: { id: "turn-1", status: "inProgress" },
      } } });
      emit({ backend: "codex", notification: { method: "item/started", params: {
        threadId: "thread-1", turnId: "turn-1",
        item: { id: "tool-1", type: "commandExecution", status: "in_progress", command: "fixture" },
      } } });
      emit({ backend: "codex", notification: { method: "turn/completed", params: {
        threadId: "thread-1", turnId: "turn-1",
        turn: { id: "turn-1", status: "completed", output: [] },
      } } });
      // The startup response can be queued before React commits completion.
      result.current.setActiveTurnId("turn-1");
    });
    expect(result.current.activeTurnId).toBeUndefined();
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();
    expect(result.current.agentCommandThreadKeys["codex:thread-1"]).toBe(true);
    expect(logRendererDiagnostic).toHaveBeenCalledWith({
      level: "info",
      message: "renderer received terminal turn notification",
      details: {
        method: "turn/completed",
        threadKey: "codex:thread-1",
        turnId: "turn-1",
        focused: true,
      },
    });
    expect(result.current.entries).toEqual([expect.objectContaining({
      type: "activity", status: "in_progress",
      details: [expect.objectContaining({ status: "in_progress" })],
      turn: expect.objectContaining({ id: "turn-1", status: "completed" }),
    })]);
    act(() => { result.current.setActiveTurnId("turn-1"); });
    expect(result.current.activeTurnId).toBeUndefined();
    expect(result.current.agentCommandThreadKeys["codex:thread-1"]).toBe(true);
    act(() => {
      emit({ backend: "codex", notification: { method: "turn/started", params: {
        threadId: "thread-1", turnId: "turn-1",
        turn: { id: "turn-1", status: "inProgress" },
      } } });
    });
    expect(result.current.activeTurnId).toBeUndefined();
    act(() => {
      emit({ backend: "codex", notification: { method: "item/completed", params: {
        threadId: "thread-1", turnId: "turn-1",
        item: { id: "tool-1", type: "commandExecution", status: "completed", command: "fixture" },
      } } });
    });
    expect(result.current.agentCommandThreadKeys["codex:thread-1"]).toBeUndefined();
    act(() => {
      emit({ backend: "codex", notification: { method: "turn/started", params: {
        threadId: "thread-1", turnId: "turn-2",
        turn: { id: "turn-2", status: "inProgress" },
      } } });
      result.current.setActiveTurnId("turn-1");
    });
    expect(result.current.activeTurnId).toBe("turn-2");
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBe(true);
  });

  it("does not keep list thinking after completed live activity is retained", async () => {
    const agentEventListeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        agentEventListeners.add(listener);
        return () => {
          agentEventListeners.delete(listener);
        };
      },
      readThread: vi.fn(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );
    await flushReactUpdates();

    await waitForThreadHydration(result);

    await act(async () => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "turn/started",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              turn: {
                id: "turn-1",
                status: "inProgress",
              },
            },
          },
        });
        listener({
          backend: "codex",
          notification: {
            method: "item/started",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              item: {
                id: "command-1",
                type: "commandExecution",
                status: "in_progress",
                command: "pnpm test",
              },
            },
          },
        });
      }
    });

    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBe(true);

    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "item/completed",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              item: {
                id: "command-1",
                type: "commandExecution",
                status: "completed",
                command: "pnpm test",
                aggregatedOutput: "Tests passed.",
              },
            },
          },
        });
        listener({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              turn: {
                id: "turn-1",
                status: "completed",
                output: [],
              },
            },
          },
        });
      }
    });

    expect(result.current.entries).toEqual([
      expect.objectContaining({
        type: "activity",
        status: "completed",
        turn: expect.objectContaining({
          id: "turn-1",
          status: "completed",
        }),
      }),
    ]);
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();
    await flushReactUpdates();
  });

  it("does not keep list thinking from completed usage with stale turn metadata", async () => {
    let agentEventHandler: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: vi.fn(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      result.current.setActiveTurnId("turn-2");
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            tokenUsage: {
              last_token_usage: {
                input_tokens: 1_200,
                cached_input_tokens: 200,
                output_tokens: 50,
                reasoning_output_tokens: 10,
              },
            },
          },
        },
      });
    });

    expect(result.current.entries).toEqual([
      expect.objectContaining({
        id: "live-token-usage-turn-1",
        status: "completed",
        type: "activity",
        turn: expect.objectContaining({
          id: "turn-1",
          status: "completed",
        }),
      }),
    ]);
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBe(true);

    act(() => {
      result.current.setActiveTurnId(undefined);
    });

    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();
  });

  it.each([false, true])("does not revive an idle turn from a pending dynamic tool call (live completion: %s)", async (liveCompletion) => {
    let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
    const idleResponse: AppServerReadThreadResponse = {
      ...readThreadResponse({ entries: [], hasPreviousPage: false }),
      // An asynchronous host tool can outlive the provider turn that called it.
      pendingRequest: {
        method: "item/tool/call",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-1",
          requestId: "call-1",
          namespace: "pwragent",
          tool: "manage_mcp_connections",
          arguments: { action: "list" },
        },
      },
    };
    const readThread = vi.fn().mockResolvedValue(idleResponse);
    if (liveCompletion) {
      readThread.mockResolvedValueOnce(readThreadResponse({ entries: [], hasPreviousPage: false }));
    }
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => { emit = listener; return () => undefined; },
      readThread,
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi,
      thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
    }));
    await waitForThreadHydration(result);
    if (liveCompletion) {
      act(() => {
        emit({ backend: "codex", notification: { method: "turn/started", params: {
          threadId: "thread-1", turnId: "turn-1",
          turn: { id: "turn-1", status: "inProgress" },
        } } });
        emit({ backend: "codex", notification: { method: "thread/status/changed", params: {
          threadId: "thread-1", status: { type: "idle" },
        } } });
        emit({ backend: "codex", notification: { method: "turn/completed", params: {
          threadId: "thread-1", turnId: "turn-1",
          turn: { id: "turn-1", status: "completed", output: [] },
        } } });
      });
      await waitFor(() => expect(readThread.mock.calls.length).toBeGreaterThan(1));
      await waitForThreadHydration(result);
    }
    expect(result.current.activeTurnId).toBeUndefined();
    expect(result.current.pendingStatusText).toBeUndefined();
    expect(result.current.threadBusy).toBe(false);
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();

    await act(async () => { await result.current.reload(); });
    expect(result.current.activeTurnId).toBeUndefined();
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();
  });

  it.each(["idle", "notLoaded"] as const)("logs and clears stale thinking when a selected thread read reports %s", async (threadStatus) => {
    const logRendererDiagnostic = vi.fn(async () => undefined);
    const readThread = vi
      .fn()
      .mockImplementationOnce(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }))
      .mockImplementationOnce(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        threadStatus,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }));
    const desktopApi: DesktopApi = {
      logRendererDiagnostic,
      readThread,
    };

    const { result, rerender } = renderHook(
      ({ currentThread }) =>
        useThreadSessionState({
          desktopApi,
          thread: currentThread,
        }),
      {
        initialProps: {
          currentThread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
        },
      }
    );

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(1);
    });

    act(() => {
      result.current.setPendingStatusText("Thinking");
    });

    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBe(true);

    rerender({
      currentThread: buildThread({ id: "thread-1", updatedAt: 2_000 }),
    });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();
    });

    expect(logRendererDiagnostic).toHaveBeenCalledTimes(1);
    expect(logRendererDiagnostic).toHaveBeenCalledWith({
      details: expect.objectContaining({
        threadKey: "codex:thread-1",
        threadStatus,
        reasons: expect.arrayContaining([
          expect.objectContaining({ kind: "pendingStatus" }),
        ]),
      }),
      level: "warn",
      message: threadStatus === "idle"
        ? "stale thinking state cleared after idle thread read"
        : "stale thinking state cleared after unloaded thread read",
    });
  });

  it("rehydrates stale thinking when navigation reports a missed remote completion", async () => {
    const activeTurn = {
      id: "turn-1",
      status: "in_progress" as const,
      startedAt: 5_000,
    };
    const completedTurn = {
      ...activeTurn,
      status: "completed" as const,
      completedAt: 6_000,
    };
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(readThreadResponse({
        entries: [
          {
            type: "message",
            id: "commentary-1",
            role: "assistant",
            phase: "commentary",
            text: "Working remotely.",
            turn: activeTurn,
          },
        ],
        hasPreviousPage: false,
        threadStatus: "active",
      }))
      .mockResolvedValueOnce(readThreadResponse({
        entries: [
          {
            type: "message",
            id: "final-1",
            role: "assistant",
            phase: "final",
            text: "Done.",
            turn: completedTurn,
          },
        ],
        hasPreviousPage: false,
        threadStatus: "idle",
      }));
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };

    const { result, rerender } = renderHook(
      ({ threadStatus }: { threadStatus: "active" | "idle" }) =>
        useThreadSessionState({
          desktopApi,
          thread: {
            ...buildThread({ id: "thread-1", updatedAt: 1_000 }),
            threadStatus,
          },
        }),
      {
        initialProps: {
          threadStatus: "active" as "active" | "idle",
        },
      }
    );

    await waitForThreadHydration(result);
    expect(result.current.activeTurnId).toBe("turn-1");
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBe(true);

    // Simulate a federation viewer that missed both terminal events. Its
    // later navigation snapshot changes only the status; updatedAt is the
    // same as the already-hydrated active snapshot.
    rerender({ threadStatus: "idle" });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    }, { timeout: 3_000 });
    await waitFor(() => {
      expect(result.current.activeTurnId).toBeUndefined();
      expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();
      expect(result.current.threadBusy).toBe(false);
    });
  });

  it("keeps remote idle, start and completed updates on the live stream without snapshot reads", async () => {
    const readThread = vi.fn().mockResolvedValue(readThreadResponse({
      entries: [], hasPreviousPage: false, threadStatus: "idle",
    }));
    let emit: (event: AgentEvent) => void = () => undefined;
    const desktopApi: DesktopApi = {
      readThread,
      onAgentEvent: (listener) => { emit = listener; return () => undefined; },
    };
    const target = { scope: "remote" as const, instanceId: "owner-m5" };
    const { result, rerender } = renderHook(
      ({ updatedAt, status }: { updatedAt: number; status: "active" | "idle" }) => useThreadSessionState({
        desktopApi,
        thread: {
          ...buildThread({ id: "thread-1", updatedAt }),
          threadStatus: status,
          federation: {
            ref: { backend: "codex", target, threadId: "thread-1" },
            instanceLabel: "Remote M5",
            capabilities: ["thread_detail", "event_subscriptions"],
          },
        },
      }),
      { initialProps: { updatedAt: 1_000, status: "idle" as "active" | "idle" } },
    );
    await waitForThreadHydration(result);
    expect(readThread).toHaveBeenCalledTimes(1);
    // Admission can update navigation before the turn/started event arrives.
    rerender({ updatedAt: 2_000, status: "idle" });
    await act(async () => undefined);
    expect(readThread).toHaveBeenCalledTimes(1);
    act(() => emit({
      backend: "codex", federationTarget: target,
      notification: { method: "turn/started", params: {
        threadId: "thread-1", turn: { id: "turn-1", status: "in_progress" },
      } },
    }));
    // Provider startup briefly reports idle after the optimistic turn starts.
    act(() => emit({ backend: "codex", federationTarget: target, notification: {
      method: "thread/status/changed", params: { threadId: "thread-1", status: { type: "idle" } },
    } }));
    rerender({ updatedAt: 2_500, status: "idle" });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2_100)); });
    expect(readThread).toHaveBeenCalledTimes(1);
    rerender({ updatedAt: 3_000, status: "active" });
    act(() => emit({
      backend: "codex", federationTarget: target,
      notification: { method: "item/completed", params: {
        threadId: "thread-1", turnId: "turn-1",
        item: { id: "final-1", type: "agentMessage", phase: "final_answer", text: "Finished through the live stream." },
      } },
    }));
    // Idle precedes the terminal notification and must not leave a timer armed.
    act(() => emit({ backend: "codex", federationTarget: target, notification: {
      method: "thread/status/changed", params: { threadId: "thread-1", status: { type: "idle" } },
    } }));
    // Codex can send an empty terminal turn after delivering its final item.
    act(() => emit({
      backend: "codex", federationTarget: target,
      notification: { method: "turn/completed", params: {
        threadId: "thread-1", turnId: "turn-1", turn: { id: "turn-1", status: "completed", output: [] },
      } },
    }));
    rerender({ updatedAt: 4_000, status: "idle" });
    await act(async () => undefined);
    expect(result.current.activeTurnId).toBeUndefined();
    expect(result.current.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "message", id: "final-1", text: "Finished through the live stream." }),
    ]));
    expect(readThread).toHaveBeenCalledTimes(1);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2_100)); });
    expect(readThread).toHaveBeenCalledTimes(1);
    // Pricing/metadata changes after completion are not transcript invalidations.
    rerender({ updatedAt: 5_000, status: "idle" });
    await act(async () => undefined);
    expect(readThread).toHaveBeenCalledTimes(1);
  });

  it("streams an active remote thread without rereading on timestamps, then recovers after stream acknowledgement", async () => {
    const activeTurn = {
      id: "turn-1",
      status: "in_progress" as const,
      startedAt: 5_000,
    };
    const pendingRequest: AppServerToolRequestUserInputNotification = {
      method: "item/tool/requestUserInput",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "input-1",
        requestId: "input-request-1",
        questions: [
          {
            id: "scope",
            header: "Scope",
            question: "How should I proceed?",
            isOther: false,
            isSecret: false,
            options: [
              {
                label: "Skip backport (Recommended)",
                description: "The target branch has no affected suite.",
              },
            ],
          },
        ],
      },
    };
    const initialEntry: AppServerThreadMessageEntry = {
      type: "message",
      id: "user-1",
      role: "user",
      text: "Backport the change.",
      turn: activeTurn,
    };
    const caughtUpEntry: AppServerThreadMessageEntry = {
      type: "message",
      id: "commentary-1",
      role: "assistant",
      phase: "commentary",
      text: "The release branch has no affected suite.",
      turn: activeTurn,
    };
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(readThreadResponse({
        entries: [initialEntry],
        hasPreviousPage: false,
        threadStatus: "active",
      }))
      .mockResolvedValueOnce({
        ...readThreadResponse({
          entries: [initialEntry, caughtUpEntry],
          hasPreviousPage: false,
          threadStatus: "active",
        }),
        pendingRequest,
      });
    let emit: (event: AgentEvent) => void = () => undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => { emit = listener; return () => undefined; },
      readThread,
    };
    const remoteThread = (updatedAt: number): NavigationThreadSummary => ({
      ...buildThread({ id: "thread-1", updatedAt }),
      threadStatus: "active",
      federation: {
        ref: {
          backend: "codex",
          target: {
            scope: "remote",
            instanceId: "owner-m5",
          },
          threadId: "thread-1",
        },
        instanceLabel: "Remote M5",
        capabilities: [
          "thread_detail",
          "pending_request_control",
          "event_subscriptions",
        ],
      },
    });

    const { result, rerender } = renderHook(
      ({ updatedAt }: { updatedAt: number }) =>
        useThreadSessionState({
          desktopApi,
          thread: remoteThread(updatedAt),
        }),
      { initialProps: { updatedAt: 1_000 } },
    );

    await waitForThreadHydration(result);
    expect(readThread).toHaveBeenCalledTimes(1);
    expect(result.current.activeTurnId).toBe("turn-1");
    expect(result.current.pendingUserInput).toBeUndefined();

    rerender({ updatedAt: 2_000 });
    await act(async () => undefined);
    expect(readThread).toHaveBeenCalledTimes(1);
    act(() => emit({
      backend: "codex",
      federationTarget: { scope: "remote", instanceId: "owner-m5" },
      notification: {
        method: "item/agentMessage/delta",
        params: { threadId: "thread-1", turnId: "turn-1", itemId: "live-message", delta: "Live streamed commentary", phase: "commentary" },
      },
    }));
    expect(result.current.pendingAssistantMessage?.text).toBe("Live streamed commentary");
    expect(readThread).toHaveBeenCalledTimes(1);
    act(() => emit({
      backend: "codex",
      federationTarget: { scope: "remote", instanceId: "owner-m5" },
      notification: {
        method: "federation/eventStream/changed",
        params: { instanceId: "owner-m5", epoch: "reconnected-stream" },
      },
    }));

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(result.current.entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "commentary-1",
            text: "The release branch has no affected suite.",
          }),
        ]),
      );
      expect(result.current.pendingStatusText).toBe("Waiting for input");
      expect(result.current.pendingUserInput).toMatchObject({
        requestId: "input-request-1",
        questions: [{ id: "scope" }],
      });
    });
    expect(readThread).toHaveBeenLastCalledWith(expect.objectContaining({
      federationTarget: {
        scope: "remote",
        instanceId: "owner-m5",
      },
      threadId: "thread-1",
    }));
  });

  it.each([1_000, 2_000])("catches up renewed window-local interest while another window preserves the subscription (updatedAt=%s)", async (updatedAt) => {
    const remoteThread: NavigationThreadSummary = {
      ...buildThread({ id: "thread-1", updatedAt: 1_000 }),
      threadStatus: "active",
      federation: {
        ref: { backend: "codex", threadId: "thread-1", target: { scope: "remote", instanceId: "owner-m5" } },
        instanceLabel: "Remote M5", capabilities: ["event_subscriptions", "thread_detail", "pending_request_control"],
      },
    };
    const activeTurn = { id: "turn-1", status: "in_progress" as const, startedAt: 5_000 };
    const initialEntry: AppServerThreadMessageEntry = {
      type: "message", id: "user-1", role: "user", text: "Continue remotely.", turn: activeTurn,
    };
    let ownerResponse = readThreadResponse({ entries: [initialEntry], hasPreviousPage: false, threadStatus: "active" });
    const demands = new Map<number, string[]>();
    const listeners = new Map<number, (event: AgentEvent) => void>();
    let aggregate = "[]";
    let ownerSubscriptionChanges = 0;
    const createWindow = (id: number) => {
      const readThread = vi.fn(async (request: { threadId: string }) => request.threadId === "thread-1" ? ownerResponse
        : readThreadResponse({ threadId: request.threadId, entries: [], hasPreviousPage: false }));
      const api: DesktopApi = {
        readThread,
        onAgentEvent: (listener) => { listeners.set(id, listener); return () => { listeners.delete(id); }; },
        setFederationEventSubscriptions: async ({ subscriptions }) => {
          const selected = subscriptions.flatMap((subscription) => subscription.threadSelection?.kind === "threads"
            ? subscription.threadSelection.threads.map((thread) => thread.threadId) : []);
          demands.set(id, selected);
          const next = JSON.stringify([...new Set([...demands.values()].flat())].sort());
          if (next !== aggregate) { aggregate = next; ownerSubscriptionChanges += 1; }
          return { subscriptions };
        },
      };
      return { api, readThread };
    };
    const first = createWindow(1);
    const second = createWindow(2);
    const useWindow = (api: DesktopApi, thread: NavigationThreadSummary) => {
      useFederationThreadEventSubscriptions({ desktopApi: api, enabled: true, selectedThread: thread, threads: [remoteThread] });
      return useThreadSessionState({ desktopApi: api, thread });
    };
    const retained = renderHook(() => useWindow(second.api, remoteThread));
    const switched = renderHook(({ thread }) => useWindow(first.api, thread), { initialProps: { thread: remoteThread } });
    await waitForThreadHydration(retained.result);
    await waitForThreadHydration(switched.result);
    expect(ownerSubscriptionChanges).toBe(1);
    switched.rerender({ thread: buildThread({ id: "thread-2", updatedAt: 1_000 }) });
    await waitFor(() => expect(switched.result.current.response?.threadId).toBe("thread-2"));

    const pendingRequest: AppServerToolRequestUserInputNotification = {
      method: "item/tool/requestUserInput",
      params: { threadId: "thread-1", turnId: "turn-1", requestId: "prompt-1", questions: [{
        id: "scope", header: "Scope", question: "Continue?", isOther: false, isSecret: false,
        options: [{ label: "Yes", description: "Continue the work." }],
      }] },
    };
    const commentary: AppServerThreadMessageEntry = {
      type: "message", id: "commentary-1", role: "assistant", phase: "commentary", text: "Need your decision.", turn: activeTurn,
    };
    ownerResponse = {
      ...readThreadResponse({ entries: [initialEntry, commentary], hasPreviousPage: false, threadStatus: "active" }),
      pendingRequest,
    };
    act(() => {
      for (const [id, demand] of demands) {
        if (demand.includes("thread-1")) listeners.get(id)?.({
          backend: "codex", federationTarget: { scope: "remote", instanceId: "owner-m5" }, notification: pendingRequest,
        });
      }
    });
    expect(retained.result.current.pendingUserInput?.requestId).toBe("prompt-1");
    expect(switched.result.current.pendingUserInput).toBeUndefined();
    switched.rerender({ thread: { ...remoteThread, updatedAt } });
    await waitFor(() => expect(switched.result.current.pendingUserInput?.requestId).toBe("prompt-1"));
    expect(switched.result.current.entries).toEqual(expect.arrayContaining([expect.objectContaining({ text: "Need your decision." })]));
    expect(first.readThread.mock.calls.filter(([request]) => request.threadId === "thread-1")).toHaveLength(2);
    expect(second.readThread).toHaveBeenCalledTimes(1);
    // No new process-wide subscription and no acknowledgement was emitted.
    expect(ownerSubscriptionChanges).toBe(1);
    switched.rerender({ thread: { ...remoteThread, updatedAt: 3_000 } });
    await act(async () => undefined);
    expect(first.readThread.mock.calls.filter(([request]) => request.threadId === "thread-1")).toHaveLength(2);
  });

  it("catches up when stream acknowledgement arrives during an older in-flight read", async () => {
    let resolveInitial!: (response: AppServerReadThreadResponse) => void;
    const initial = new Promise<AppServerReadThreadResponse>((resolve) => { resolveInitial = resolve; });
    const response = readThreadResponse({ entries: [], hasPreviousPage: false, threadStatus: "active" });
    const readThread = vi.fn().mockReturnValueOnce(initial).mockResolvedValue(response);
    let emit: (event: AgentEvent) => void = () => undefined;
    const desktopApi: DesktopApi = {
      readThread,
      onAgentEvent: (listener) => { emit = listener; return () => undefined; },
    };
    const remoteThread: NavigationThreadSummary = {
      ...buildThread({ id: "thread-1", updatedAt: 1_000 }),
      threadStatus: "active",
      federation: {
        ref: { backend: "codex", threadId: "thread-1", target: { scope: "remote", instanceId: "owner-m5" } },
        instanceLabel: "Remote M5", capabilities: ["event_subscriptions", "thread_detail"],
      },
    };
    const { result, rerender } = renderHook(({ updatedAt }) => useThreadSessionState({
      desktopApi, thread: { ...remoteThread, updatedAt },
    }), { initialProps: { updatedAt: 1_000 } });
    await waitFor(() => expect(readThread).toHaveBeenCalledTimes(1));
    act(() => emit({
      backend: "codex", federationTarget: { scope: "remote", instanceId: "other-owner" },
      notification: { method: "federation/eventStream/changed", params: { instanceId: "other-owner", epoch: "other" } },
    }));
    act(() => emit({
      backend: "codex", federationTarget: { scope: "remote", instanceId: "owner-m5" },
      notification: { method: "federation/eventStream/changed", params: { instanceId: "owner-m5", epoch: "new-stream" } },
    }));
    expect(readThread).toHaveBeenCalledTimes(1);
    await act(async () => resolveInitial(response));
    await waitForThreadHydration(result);
    await waitFor(() => expect(readThread).toHaveBeenCalledTimes(2));
    // Some backends report active status before they expose a turn id.
    rerender({ updatedAt: 2_000 });
    await act(async () => undefined);
    expect(readThread).toHaveBeenCalledTimes(2);
  });

  it("does not immediately retry a failed active remote rehydration", async () => {
    const activeTurn = {
      id: "turn-1",
      status: "in_progress" as const,
      startedAt: 5_000,
    };
    const readThread = vi
      .fn()
      .mockResolvedValueOnce(readThreadResponse({
        entries: [
          {
            type: "message",
            id: "user-1",
            role: "user",
            text: "Continue remotely.",
            turn: activeTurn,
          },
        ],
        hasPreviousPage: false,
        threadStatus: "active",
      }))
      .mockRejectedValue(new Error("Remote federation unavailable"));
    let emit: (event: AgentEvent) => void = () => undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => { emit = listener; return () => undefined; },
      readThread,
    };
    const remoteThread = (updatedAt: number): NavigationThreadSummary => ({
      ...buildThread({ id: "thread-1", updatedAt }),
      threadStatus: "active",
      federation: {
        ref: {
          backend: "codex",
          target: {
            scope: "remote",
            instanceId: "owner-m5",
          },
          threadId: "thread-1",
        },
        instanceLabel: "Remote M5",
        capabilities: [
          "thread_detail",
          "event_subscriptions",
        ],
      },
    });

    const { result, rerender } = renderHook(
      ({ updatedAt }: { updatedAt: number }) =>
        useThreadSessionState({
          desktopApi,
          thread: remoteThread(updatedAt),
        }),
      { initialProps: { updatedAt: 1_000 } },
    );

    await waitForThreadHydration(result);
    expect(readThread).toHaveBeenCalledTimes(1);

    rerender({ updatedAt: 2_000 });
    await act(async () => undefined);
    expect(readThread).toHaveBeenCalledTimes(1);
    act(() => emit({
      backend: "codex",
      federationTarget: { scope: "remote", instanceId: "owner-m5" },
      notification: {
        method: "federation/eventStream/changed",
        params: { instanceId: "owner-m5", epoch: "reconnected-stream" },
      },
    }));

    await waitFor(() => {
      expect(result.current.error).toBe("Remote federation unavailable");
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(readThread).toHaveBeenCalledTimes(2);
    expect(result.current.activeTurnId).toBe("turn-1");
  });

  it("cancels missed-completion reconciliation when navigation becomes active again", async () => {
    const activeTurn = {
      id: "turn-1",
      status: "in_progress" as const,
      startedAt: 5_000,
    };
    const readThread = vi.fn(async () => readThreadResponse({
      entries: [
        {
          type: "message",
          id: "commentary-1",
          role: "assistant",
          phase: "commentary",
          text: "Still working.",
          turn: activeTurn,
        },
      ],
      hasPreviousPage: false,
      threadStatus: "active",
    }));
    const desktopApi: DesktopApi = {
      onAgentEvent: () => () => undefined,
      readThread,
    };
    const { result, rerender } = renderHook(
      ({ threadStatus }: { threadStatus: "active" | "idle" }) =>
        useThreadSessionState({
          desktopApi,
          thread: {
            ...buildThread({ id: "thread-1", updatedAt: 1_000 }),
            threadStatus,
          },
        }),
      {
        initialProps: {
          threadStatus: "active" as "active" | "idle",
        },
      }
    );

    await waitForThreadHydration(result);
    expect(result.current.activeTurnId).toBe("turn-1");
    expect(readThread).toHaveBeenCalledTimes(1);

    vi.useFakeTimers();
    try {
      rerender({ threadStatus: "idle" });
      rerender({ threadStatus: "active" });

      act(() => {
        vi.advanceTimersByTime(2_000);
      });

      expect(readThread).toHaveBeenCalledTimes(1);
      expect(result.current.activeTurnId).toBe("turn-1");
      expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBe(true);
      expect(result.current.threadBusy).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores thinking from active backend status after renderer HMR", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: vi.fn(async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        threadStatus: "active" as const,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })),
    };

    const { result, rerender } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: {
          ...buildThread({ id: "thread-1", updatedAt: 1_000 }),
          threadStatus: "active" as const,
        },
      })
    );

    await waitFor(() => {
      expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBe(true);
      expect(result.current.pendingStatusText).toBe("Thinking");
      expect(result.current.threadBusy).toBe(true);
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/status/changed",
          params: {
            threadId: "thread-1",
            status: { type: "idle" },
          },
        },
      });
    });

    await waitFor(() => {
      expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();
      expect(result.current.threadBusy).toBe(false);
    });

    rerender();

    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();
    expect(result.current.pendingStatusText).toBeUndefined();
    expect(result.current.threadBusy).toBe(false);
  });

  it("recovers agent commands after reload without Thinking or occupying the turn slot", async () => {
    const desktopApi: DesktopApi = {
      readThread: async ({ threadId }) => readThreadResponse({ threadId, entries: [], hasPreviousPage: false, threadStatus: "idle" }),
      listBackgroundTerminals: vi.fn(async () => ({ supported: true, terminals: [
        { itemId: "command-1", processId: "session-1", command: "pnpm dev", cwd: "/fixture/project" },
      ] })),
    };
    const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread: buildThread({ id: "thread-1", updatedAt: 1_000 }) }));
    await waitForThreadHydration(result);
    await waitFor(() => expect(result.current.backgroundTerminals).toHaveLength(1));
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();
    expect(result.current.agentCommandThreadKeys["codex:thread-1"]).toBe(true);
    expect(result.current.pendingStatusText).toBeUndefined();
    expect(result.current.agentCommandsStatus).toEqual({ count: 1, command: "pnpm dev" });
    expect(result.current.activeTurnId).toBeUndefined();
    expect(result.current.threadBusy).toBe(false);
  });

  it("keeps a live turn's own command out of the agent commands status while text streams", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: async ({ threadId }) => readThreadResponse({
        threadId,
        entries: [],
        hasPreviousPage: false,
        threadStatus: "idle",
      }),
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi,
      thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
    }));
    await waitForThreadHydration(result);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: { id: "tool-1", type: "commandExecution", command: "pnpm test", status: "inProgress" },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/transientMessage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "transient-thought:turn-1",
            role: "assistant",
            text: "Running the tests.",
            phase: "commentary",
          },
        },
      });
    });

    // Streamed text clears the pending status, which is what the
    // transcript used to rely on to hide the post-turn line.
    expect(result.current.threadBusy).toBe(true);
    expect(result.current.pendingStatusText).toBeUndefined();
    expect(result.current.agentCommandsStatus).toBeUndefined();
  });

  it("names a surviving command only when it is the only one", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: async ({ threadId }) => readThreadResponse({ threadId, entries: [], hasPreviousPage: false, threadStatus: "idle" }),
      listBackgroundTerminals: vi.fn(async () => ({ supported: true, terminals: [
        { itemId: "command-1", processId: "session-1", command: "pnpm dev", cwd: "/fixture/project" },
      ] })),
    };
    const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread: buildThread({ id: "thread-1", updatedAt: 1_000 }) }));
    await waitForThreadHydration(result);
    await waitFor(() => expect(result.current.backgroundTerminals).toHaveLength(1));

    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
        },
      });
      for (const id of ["command-1", "command-2"]) {
        agentEventHandler?.({
          backend: "codex",
          notification: {
            method: "item/started",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              item: { id, type: "commandExecution", command: "pnpm dev", status: "inProgress" },
            },
          },
        });
      }
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/status/changed",
          params: { threadId: "thread-1", status: { type: "idle" } },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: { threadId: "thread-1", turnId: "turn-1", turn: { id: "turn-1", status: "completed", output: [] } },
        },
      });
    });

    // The list has not caught up with the second command yet.
    expect(result.current.agentCommandsStatus).toEqual({ count: 2 });
  });

  it("drops tracked commands that Codex's terminal list no longer names", async () => {
    // Both the session state and the terminal list subscribe.
    const listeners = new Set<(event: AgentEvent) => void>();
    const agentEventHandler = (event: AgentEvent) => {
      for (const listener of listeners) listener(event);
    };
    const listBackgroundTerminals = vi.fn(async () => ({ supported: true, terminals: [] }));
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      readThread: async ({ threadId }) => readThreadResponse({ threadId, entries: [], hasPreviousPage: false, threadStatus: "idle" }),
      listBackgroundTerminals,
    };
    const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread: buildThread({ id: "thread-1", updatedAt: 1_000 }) }));
    await waitForThreadHydration(result);

    // Two quick reads whose item/completed never reaches this window.
    act(() => {
      agentEventHandler({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
        },
      });
      for (const id of ["read-1", "read-2"]) {
        agentEventHandler({
          backend: "codex",
          notification: {
            method: "item/started",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              item: { id, type: "commandExecution", command: "git status --short", status: "inProgress" },
            },
          },
        });
      }
    });
    const readsBeforeTurnEnd = listBackgroundTerminals.mock.calls.length;
    act(() => {
      agentEventHandler({
        backend: "codex",
        notification: {
          method: "thread/status/changed",
          params: { threadId: "thread-1", status: { type: "idle" } },
        },
      });
      agentEventHandler({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: { threadId: "thread-1", turnId: "turn-1", turn: { id: "turn-1", status: "completed", output: [] } },
        },
      });
    });

    await waitFor(() => expect(listBackgroundTerminals.mock.calls.length).toBeGreaterThan(readsBeforeTurnEnd));
    await waitFor(() => expect(result.current.agentCommandsStatus).toBeUndefined());
    expect(result.current.agentCommandThreadKeys["codex:thread-1"]).toBeUndefined();
  });

  it("shows a surviving Codex command without blocking the next turn", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
      readThread: async ({ threadId }) => readThreadResponse({
        threadId,
        entries: [],
        hasPreviousPage: false,
        threadStatus: "idle",
      }),
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi,
      thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
    }));
    await waitForThreadHydration(result);

    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: { id: "tool-1", type: "commandExecution", command: "pnpm dev", status: "inProgress" },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/status/changed",
          params: { threadId: "thread-1", status: { type: "idle" } },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: { threadId: "thread-1", turnId: "turn-1", turn: { id: "turn-1", status: "completed", output: [] } },
        },
      });
    });

    expect(result.current.activeTurnId).toBeUndefined();
    expect(result.current.threadBusy).toBe(false);
    // The turn is over: no Thinking, and the surviving command is reported
    // separately so the transcript and navigation can point at it.
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();
    expect(result.current.agentCommandThreadKeys["codex:thread-1"]).toBe(true);
    expect(result.current.pendingStatusText).toBeUndefined();
    expect(result.current.agentCommandsStatus).toEqual({ count: 1 });
    expect(result.current.entries.flatMap((entry) => entry.type === "activity" ? entry.details : [])
      .find((detail) => detail.id === "tool-1")?.status).toBe("in_progress");

    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: "thread-1", turn: { id: "turn-2", status: "inProgress" } },
        },
      });
    });
    expect(result.current.activeTurnId).toBe("turn-2");
    expect(result.current.threadBusy).toBe(true);
    expect(result.current.pendingStatusText).toBe("Thinking");

    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: { id: "tool-1", type: "commandExecution", command: "pnpm dev", status: "completed" },
          },
        },
      });
    });

    expect(result.current.activeTurnId).toBe("turn-2");
    expect(result.current.threadBusy).toBe(true);
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBe(true);
    expect(result.current.pendingStatusText).toBe("Thinking");
    expect(result.current.entries.flatMap((entry) => entry.type === "activity" ? entry.details : [])
      .find((detail) => detail.id === "tool-1")?.status).toBe("completed");

    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: { threadId: "thread-1", turnId: "turn-2", turn: { id: "turn-2", status: "completed", output: [] } },
        },
      });
    });
    expect(result.current.threadBusy).toBe(false);
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();
    expect(result.current.pendingStatusText).toBeUndefined();
    expect(result.current.agentCommandsStatus).toBeUndefined();
    expect(result.current.agentCommandThreadKeys["codex:thread-1"]).toBeUndefined();
  });

  it("clears a tracked command when it finishes after its thread loses focus", async () => {
    let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => { emit = callback; return () => undefined; },
      readThread: async ({ threadId }) => readThreadResponse({
        threadId,
        entries: [],
        hasPreviousPage: false,
      }),
    };
    const { result, rerender } = renderHook(
      ({ threadId }: { threadId: string }) => useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: threadId, updatedAt: 1_000 }),
      }),
      { initialProps: { threadId: "thread-1" } },
    );
    await waitForThreadHydration(result);

    await act(async () => {
      emit({ backend: "codex", notification: { method: "turn/started", params: {
        threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" },
      } } });
      emit({ backend: "codex", notification: { method: "item/started", params: {
        threadId: "thread-1", turnId: "turn-1",
        item: { id: "tool-1", type: "commandExecution", status: "inProgress", command: "pnpm test" },
      } } });
      emit({ backend: "codex", notification: { method: "turn/completed", params: {
        threadId: "thread-1", turnId: "turn-1",
        turn: { id: "turn-1", status: "completed", output: [] },
      } } });
    });
    // A command that outlived its turn is not Thinking; navigation marks it.
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();
    expect(result.current.agentCommandThreadKeys["codex:thread-1"]).toBe(true);

    await act(async () => { rerender({ threadId: "thread-2" }); });
    await act(async () => {
      emit({ backend: "codex", notification: { method: "item/completed", params: {
        threadId: "thread-1", turnId: "turn-1",
        item: { id: "tool-1", type: "commandExecution", status: "completed", command: "pnpm test" },
      } } });
    });
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();
    expect(result.current.agentCommandThreadKeys["codex:thread-1"]).toBeUndefined();
  });

  it("clears a tracked command when its Codex app server exits", async () => {
    let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => { emit = callback; return () => undefined; },
      readThread: async ({ threadId }) => readThreadResponse({
        threadId,
        entries: [],
        hasPreviousPage: false,
      }),
    };
    const { result } = renderHook(() => useThreadSessionState({
      desktopApi,
      thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
    }));
    await waitForThreadHydration(result);

    await act(async () => {
      emit({ backend: "codex", notification: { method: "turn/started", params: {
        threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" },
      } } });
      emit({ backend: "codex", notification: { method: "item/started", params: {
        threadId: "thread-1", turnId: "turn-1",
        item: { id: "tool-1", type: "commandExecution", status: "inProgress", command: "pnpm test" },
      } } });
      emit({ backend: "codex", notification: { method: "turn/completed", params: {
        threadId: "thread-1", turnId: "turn-1",
        turn: { id: "turn-1", status: "completed", output: [] },
      } } });
      emit({ backend: "codex", notification: { method: "thread/status/changed", params: {
        threadId: "thread-1", status: { type: "notLoaded" },
      } } });
    });
    expect(result.current.thinkingThreadKeys["codex:thread-1"]).toBeUndefined();
  });

  it("renders item/fileChange/outputDelta as a Changed file activity entry", async () => {
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-1",
            turn: { id: "turn-1", status: "inProgress" },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/fileChange/outputDelta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "call-file-change",
            delta:
              "Success. Updated the following files:\nM apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx\n",
          },
        },
      });
    });

    const fileChange = result.current.entries.find(
      (entry): entry is AppServerThreadActivityEntry =>
        entry.type === "activity" && entry.id === "live-file-change-call-file-change"
    );
    expect(fileChange).toBeDefined();
    expect(fileChange?.summary).toBe("Changed 1 file");
    expect(fileChange?.turn?.id).toBe("turn-1");
    expect(fileChange?.details).toEqual([
      expect.objectContaining({
        kind: "write",
        label: "Modified TranscriptList.tsx",
        path: "apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx",
      }),
    ]);
    // Sequence must be allocated so mergeTranscriptEntries' tiebreak can
    // place file-change correctly when wall-clock timestamps collide.
    expect(typeof readRendererSequence(fileChange)).toBe("number");
  });

  it("collapses add+delete deltas for the same path into a Recreated detail", async () => {
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-1",
            turn: { id: "turn-1", status: "inProgress" },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/fileChange/outputDelta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "call-file-change",
            delta:
              "Success. Updated the following files:\nA /Users/fixture-user/github/PwrAgent/.local/PR.md\nD /Users/fixture-user/github/PwrAgent/.local/PR.md\n",
          },
        },
      });
    });

    const fileChange = result.current.entries.find(
      (entry): entry is AppServerThreadActivityEntry =>
        entry.type === "activity" && entry.id === "live-file-change-call-file-change"
    );
    expect(fileChange?.summary).toBe("Changed 1 file");
    expect(fileChange?.details).toEqual([
      expect.objectContaining({
        kind: "write",
        label: "Recreated PR.md",
        path: "/Users/fixture-user/github/PwrAgent/.local/PR.md",
      }),
    ]);
  });

  it("places file-change between earlier tool activity and a later assistant commentary message", async () => {
    let now = 10_000;
    vi.spyOn(Date, "now").mockImplementation(() => now++);
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-1",
            turn: { id: "turn-1", status: "inProgress" },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "command-typecheck",
              type: "commandExecution",
              command: "pnpm typecheck",
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/fileChange/outputDelta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "call-file-change",
            delta:
              "Success. Updated the following files:\nM apps/desktop/src/renderer/src/features/composer/Composer.tsx\n",
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/agentMessage/delta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "assistant-focused-tests",
            delta: "The focused composer tests are green.",
          },
        },
      });
      // Force the pending assistant message into optimisticEntries so it
      // shows up in `entries` for the ordering assertion below. In live
      // usage the equivalent flush happens when the next `item/started`
      // arrives (e.g. the e2e command in plan-autocomplete-order).
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "command-e2e",
              type: "commandExecution",
              command: "pnpm test:e2e",
            },
          },
        },
      });
    });

    expect(transcriptLabels(result.current.entries)).toEqual([
      "activity:pnpm typecheck",
      "activity:Changed 1 file",
      "message:The focused composer tests are green.",
      "activity:pnpm test",
    ]);
  });

  it("orders file-change before later activity by rendererSequence even when wall-clock ties", async () => {
    // Reproduces the plan-autocomplete-order flake (PR #492 era): when CI
    // batches a burst of IPC events into one React render commit, the
    // render-time Date.now() stamps for tools/messages/etc. land in the
    // same ms as the file-change stamp. With the old ThreadView-owned
    // pendingProtocolActivityEntry path, file-change had no
    // rendererSequence and would fall through to "push to end". After
    // routing through useThreadSessionState the entry gets a sequence
    // from the same allocator, and mergeTranscriptEntries' tiebreak puts
    // it in the right slot regardless of clock collisions.
    vi.spyOn(Date, "now").mockReturnValue(50_000);
    let agentEventHandler:
      | ((event: {
          backend: "codex" | "acp:grok";
          notification: {
            method: string;
            params: Record<string, unknown>;
          };
        }) => void)
      | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (callback) => {
        agentEventHandler = callback as typeof agentEventHandler;
        return () => undefined;
      },
      readThread: async ({ backend, threadId }) => ({
        backend: backend ?? "codex",
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      }),
    };

    const { result } = renderHook(() =>
      useThreadSessionState({
        desktopApi,
        thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
      })
    );

    await waitForThreadHydration(result);

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-1",
            turn: { id: "turn-1", status: "inProgress" },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "command-typecheck",
              type: "commandExecution",
              command: "pnpm typecheck",
            },
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/fileChange/outputDelta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "call-file-change",
            delta:
              "Success. Updated the following files:\nM apps/desktop/src/renderer/src/features/composer/Composer.tsx\n",
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/agentMessage/delta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "assistant-focused-tests",
            delta: "The focused composer tests are green.",
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "command-e2e",
              type: "commandExecution",
              command: "pnpm test:e2e",
            },
          },
        },
      });
    });

    expect(transcriptLabels(result.current.entries)).toEqual([
      "activity:pnpm typecheck",
      "activity:Changed 1 file",
      "message:The focused composer tests are green.",
      "activity:pnpm test",
    ]);
  });
});

it("refreshes a mounted remote transcript without event subscriptions, including an idle-only completion", async () => {
  const target = { scope: "remote" as const, instanceId: "snapshot-only" };
  const initial: AppServerThreadMessageEntry = { type: "message", role: "assistant", id: "initial", text: "Working", turn: { id: "turn-1", status: "in_progress", startedAt: 1_000 } };
  const final: AppServerThreadMessageEntry = { type: "message", role: "assistant", id: "final", text: "Finished", turn: { id: "turn-1", status: "completed", completedAt: 2_000 } };
  const readThread = vi.fn().mockResolvedValueOnce(readThreadResponse({ entries: [initial], hasPreviousPage: false, threadStatus: "active" }))
    .mockResolvedValue(readThreadResponse({ entries: [initial, final], hasPreviousPage: false, threadStatus: "idle" }));
  const api: DesktopApi = { readThread, onAgentEvent: () => () => undefined };
  const { result, rerender, unmount } = renderHook(({ status }: { status: "active" | "idle" }) => useThreadSessionState({ desktopApi: api, thread: {
    ...buildThread({ id: "thread-1", updatedAt: 1_000 }), threadStatus: status,
    federation: { ref: { backend: "codex", threadId: "thread-1", target }, instanceLabel: "Snapshot peer", capabilities: ["thread_detail"] },
  } }), { initialProps: { status: "active" as "active" | "idle" } });
  await waitForThreadHydration(result);
  expect(result.current.activeTurnId).toBe("turn-1");
  rerender({ status: "idle" });
  await waitFor(() => expect(result.current.entries.some((entry) => entry.id === "final")).toBe(true), { timeout: 3_000 });
  expect(result.current.activeTurnId).toBeUndefined();
  expect(readThread).toHaveBeenCalledTimes(2);
  unmount();
});

it("promotes a sole pre-tool ACP partial reply on turn/completed to match replay visibility", async () => {
  const { buildTranscriptRenderItems } = await import(
    "../../features/thread-detail/transcript-render-items"
  );
  let emit: (event: AgentEvent) => void = () => undefined;
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => { emit = listener; return () => undefined; },
    readThread: vi.fn().mockResolvedValue({
      ...readThreadResponse({ entries: [], hasPreviousPage: false }),
      backend: "acp:antigravity",
      threadId: "acp-1",
    }),
  };
  const { result } = renderHook(() => useThreadSessionState({
    desktopApi,
    thread: { ...buildThread({ id: "acp-1", updatedAt: 1_000 }), source: "acp:antigravity" },
  }));
  await waitForThreadHydration(result, "acp-1");

  act(() => emit({
    backend: "acp:antigravity",
    notification: {
      method: "turn/started",
      params: { threadId: "acp-1", turn: { id: "turn-1", status: "in_progress" } },
    },
  }));
  act(() => emit({
    backend: "acp:antigravity",
    notification: {
      method: "item/completed",
      params: {
        threadId: "acp-1",
        turnId: "turn-1",
        item: { id: "a1", type: "agentMessage", phase: "partial", text: "Here is the screenshot." },
      },
    },
  }));
  act(() => emit({
    backend: "acp:antigravity",
    notification: {
      method: "item/completed",
      params: {
        threadId: "acp-1",
        turnId: "turn-1",
        item: { id: "t1", type: "commandExecution", command: "false", status: "failed" },
      },
    },
  }));
  act(() => emit({
    backend: "acp:antigravity",
    notification: {
      method: "turn/completed",
      params: {
        threadId: "acp-1",
        turnId: "turn-1",
        turn: { id: "turn-1", status: "completed", output: [{ type: "text", text: "Here is the screenshot." }] },
      },
    },
  }));

  const reply = result.current.entries.find((entry) => entry.id === "a1");
  expect(reply).toMatchObject({ type: "message", phase: "final", text: "Here is the screenshot." });

  // Live render items keep the sole reply visible outside collapsed groups, matching replay.
  const rendered = buildTranscriptRenderItems({
    backend: "acp:antigravity",
    entries: result.current.entries,
  });
  expect(rendered.some((item) => item.type === "entry" && item.entry.id === "a1")).toBe(true);
});

it("replaces reordered patchUpdated snapshots cleanly and prevents outputDelta duplication or summary resets", async () => {
  let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => {
      emit = listener;
      return () => undefined;
    },
    readThread: vi.fn(async () => readThreadResponse({ entries: [], hasPreviousPage: false })),
  };
  const { result } = renderHook(() =>
    useThreadSessionState({
      desktopApi,
      thread: buildThread({ id: "thread-patch", updatedAt: 1_000 }),
    }),
  );
  await waitForThreadHydration(result);

  act(() => {
    emit({
      backend: "codex",
      notification: {
        method: "item/fileChange/outputDelta",
        params: { threadId: "thread-patch", turnId: "turn-1", itemId: "fc-1", delta: "M src/a.ts\n" },
      },
    });
    emit({
      backend: "codex",
      notification: {
        method: "item/fileChange/patchUpdated",
        params: {
          threadId: "thread-patch",
          turnId: "turn-1",
          itemId: "fc-1",
          changes: [
            { path: "src/a.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-old\n+new\n" },
            { path: "src/b.ts", kind: { type: "add" }, diff: "+line1\n+line2\n" },
          ],
        },
      },
    });
    // Subsequent snapshot removes src/a.ts and keeps only src/b.ts.
    emit({
      backend: "codex",
      notification: {
        method: "item/fileChange/patchUpdated",
        params: {
          threadId: "thread-patch",
          turnId: "turn-1",
          itemId: "fc-1",
          changes: [
            { path: "src/b.ts", kind: { type: "add" }, diff: "+line1\n+line2\n+line3\n" },
          ],
        },
      },
    });
    // Trailing outputDelta must not duplicate rows or reset +/- counts to 0.
    emit({
      backend: "codex",
      notification: {
        method: "item/fileChange/outputDelta",
        params: { threadId: "thread-patch", turnId: "turn-1", itemId: "fc-1", delta: "A src/b.ts\n" },
      },
    });
  });

  const entry = result.current.entries.find((candidate) => candidate.id === "live-file-change-fc-1");
  expect(entry?.type).toBe("activity");
  if (entry?.type !== "activity") return;
  expect(entry.details).toHaveLength(1);
  expect(entry.details[0]?.path).toBe("src/b.ts");
  expect(entry.details[0]?.id).toBe("live-file-change-fc-1-patch-src/b.ts");
  expect(entry.summary).toContain("Changed 1 file");
  expect(entry.summary).toContain("+3, -0");
});

// Pinned MBT counterexample: when a brand-new mid-response thought arrives
// after a final ACP assistant bubble has already opened, live ordering must
// place `[reasoning, assistant]` matching replay and keep subsequent deltas on
// the same assistant bubble without splitting.
it("orders mid-response ACP reasoning ahead of an open final assistant bubble without splitting it", async () => {
  let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => {
      emit = listener;
      return () => undefined;
    },
    readThread: vi.fn(async () => ({
      ...readThreadResponse({ entries: [], hasPreviousPage: false }),
      backend: "acp:grok" as const,
      threadId: "grok-mid-thought",
    })),
  };
  const { result } = renderHook(() =>
    useThreadSessionState({
      desktopApi,
      thread: {
        ...buildThread({ id: "grok-mid-thought", updatedAt: 1_000 }),
        source: "acp:grok",
      },
    }),
  );
  await waitForThreadHydration(result, "grok-mid-thought");

  act(() => {
    emit({
      backend: "acp:grok",
      notification: {
        method: "turn/started",
        params: { threadId: "grok-mid-thought", turn: { id: "turn-1", status: "in_progress" } },
      },
    });
    emit({
      backend: "acp:grok",
      notification: {
        method: "item/agentMessage/delta",
        params: {
          threadId: "grok-mid-thought",
          turnId: "turn-1",
          itemId: "assistant:turn-1:0",
          delta: "AppImage or Snap",
          phase: "final",
        },
      },
    });
    emit({
      backend: "acp:grok",
      notification: {
        method: "item/reasoning/textDelta",
        params: {
          threadId: "grok-mid-thought",
          turnId: "turn-1",
          itemId: "reasoning:turn-1:0",
          contentIndex: 0,
          delta: "Double-checking Linux packaging wording.",
        },
      },
    });
    emit({
      backend: "acp:grok",
      notification: {
        method: "item/completed",
        params: {
          threadId: "grok-mid-thought",
          turnId: "turn-1",
          item: {
            id: "reasoning:turn-1:0",
            type: "reasoning",
            summary: [],
            content: ["Double-checking Linux packaging wording."],
            durationMs: 250,
          },
        },
      },
    });
    emit({
      backend: "acp:grok",
      notification: {
        method: "item/agentMessage/delta",
        params: {
          threadId: "grok-mid-thought",
          turnId: "turn-1",
          itemId: "assistant:turn-1:0",
          delta: ", we'll look into it.",
          phase: "final",
        },
      },
    });
  });

  // While streaming, the assistant bubble remains pending after the reasoning
  // entry so deltas keep appending into one bubble without splitting.
  expect(result.current.entries.map((entry) => `${entry.type}:${entry.id}`)).toEqual([
    "reasoning:reasoning:turn-1:0",
  ]);
  expect(result.current.pendingAssistantMessage).toMatchObject({
    id: "assistant:turn-1:0",
    text: "AppImage or Snap, we'll look into it.",
  });

  // Once the assistant message completes, its bumped rendererSequence keeps
  // `[reasoning, assistant]` ordering matching replay.
  act(() => {
    emit({
      backend: "acp:grok",
      notification: {
        method: "item/completed",
        params: {
          threadId: "grok-mid-thought",
          turnId: "turn-1",
          item: {
            id: "assistant:turn-1:0",
            type: "agentMessage",
            phase: "final",
            text: "AppImage or Snap, we'll look into it.",
          },
        },
      },
    });
  });

  expect(result.current.entries.map((entry) => `${entry.type}:${entry.id}`)).toEqual([
    "reasoning:reasoning:turn-1:0",
    "message:assistant:turn-1:0",
  ]);
  expect(result.current.entries[1]).toMatchObject({
    type: "message",
    role: "assistant",
    text: "AppImage or Snap, we'll look into it.",
  });
});

describe("Codex worker cards on the thread that owns the worker", () => {
  async function mountWithEvents() {
    let emit: (event: AgentEvent) => void = () => undefined;
    // What the owner reports pending on a read: the worker's request outlives
    // the thread's turn there, and the thread's own request does not.
    let ownerPending: AppServerPendingRequestNotification | undefined;
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => { emit = listener; return () => undefined; },
      readThread: vi.fn(async () => ({
        ...readThreadResponse({ entries: [], hasPreviousPage: false }),
        ...(ownerPending ? { pendingRequest: ownerPending } : {}),
      })),
    };
    const hook = renderHook(() => useThreadSessionState({
      desktopApi, thread: buildThread({ id: "thread-1", updatedAt: 1_000 }),
    }));
    await waitForThreadHydration(hook.result);
    act(() => emit({ backend: "codex", notification: { method: "turn/started", params: {
      threadId: "thread-1", turn: { id: "turn-1", status: "in_progress" },
    } } }));
    const endTurn = (method: "turn/completed" | "turn/failed") => act(() => emit({ backend: "codex", notification: {
      method,
      params: { threadId: "thread-1", turnId: "turn-1", turn: { id: "turn-1", status: method === "turn/failed" ? "failed" : "completed", output: [] } },
    } as AgentEvent["notification"] }));
    const raise = (event: AgentEvent) => {
      const params = event.notification.params as { subAgent?: unknown };
      ownerPending = params.subAgent ? event.notification as AppServerPendingRequestNotification : undefined;
      act(() => emit(event));
    };
    return { ...hook, emit: raise, endTurn };
  }

  const workerApproval = {
    method: "item/commandExecution/requestApproval",
    params: {
      threadId: "thread-1", turnId: null, requestId: "worker-approval", command: "cargo test",
      subAgent: { kind: "codex-native", threadId: "worker-1", label: "Ramanujan" },
    },
  } as const;

  it.each(["turn/completed", "turn/failed"] as const)("keeps a worker's approval when the thread's turn ends (%s)", async (method) => {
    const { result, emit, endTurn } = await mountWithEvents();
    emit({ backend: "codex", notification: workerApproval as unknown as AgentEvent["notification"] });
    endTurn(method);
    await flushReactUpdates();
    expect(result.current.pendingRequest?.params.requestId).toBe("worker-approval");
    expect(result.current.pendingStatusText).toBe("Waiting for approval");
    expect(result.current.activeTurnId).toBeUndefined();
  });

  it("still clears the thread's own approval when its turn ends", async () => {
    const { result, emit, endTurn } = await mountWithEvents();
    emit({ backend: "codex", notification: {
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thread-1", turnId: "turn-1", requestId: "own-approval", command: "ls" },
    } });
    endTurn("turn/completed");
    await flushReactUpdates();
    expect(result.current.pendingRequest).toBeUndefined();
    expect(result.current.pendingStatusText).toBeUndefined();
  });

  it("keeps a worker's question, names it when republished, and keeps the answers", async () => {
    const { result, emit, endTurn } = await mountWithEvents();
    const question = (label?: string) => ({ backend: "codex" as const, notification: {
      method: "item/tool/requestUserInput",
      params: {
        threadId: "thread-1", turnId: null, requestId: "worker-question",
        questions: [{ id: "q", header: "Pick", question: "Which schema?", isOther: true, isSecret: false, options: null }],
        subAgent: { kind: "codex-native", threadId: "worker-1", ...(label ? { label } : {}) },
      },
    } as unknown as AgentEvent["notification"] });
    emit(question());
    expect(result.current.pendingUserInput?.subAgent).toEqual({ kind: "codex-native", threadId: "worker-1" });
    act(() => result.current.updatePendingUserInput("worker-question", (state) => ({ ...state, phase: "review" })));
    emit(question("Hopper"));
    expect(result.current.pendingUserInput?.subAgent).toEqual({ kind: "codex-native", threadId: "worker-1", label: "Hopper" });
    // The operator's place in the form survives the republish.
    expect(result.current.pendingUserInput?.phase).toBe("review");
    endTurn("turn/completed");
    await flushReactUpdates();
    expect(result.current.pendingUserInput?.requestId).toBe("worker-question");
    expect(result.current.pendingStatusText).toBe("Waiting for input");
  });
});
