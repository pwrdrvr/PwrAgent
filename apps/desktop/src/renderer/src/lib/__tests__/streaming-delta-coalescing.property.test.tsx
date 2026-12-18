import type {
  AppServerNotification,
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopApi } from "../desktop-api";
import { segmentedTranscriptDisplay } from "../segmented-transcript";
import { useThreadSessionState } from "../useThreadSessionState";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

type StreamOp =
  | { kind: "startCommand"; cmdId: string }
  | { kind: "commandDelta"; cmdId: string; delta: string }
  | { kind: "completeCommand"; cmdId: string; includeOutput: boolean }
  | { kind: "startReasoning"; reasonId: string }
  | { kind: "reasoningPart"; reasonId: string; summaryIndex: number }
  | { kind: "reasoningSummaryDelta"; reasonId: string; summaryIndex: number; delta: string }
  | { kind: "reasoningTextDelta"; reasonId: string; contentIndex: number; delta: string }
  | { kind: "completeReasoning"; reasonId: string; includePayload: boolean }
  | { kind: "fileChangeDelta"; fcId: string; delta: string }
  | { kind: "fileChangePatch"; fcId: string; paths: readonly string[] }
  | { kind: "agentDelta"; msgId: string; delta: string; phase?: "commentary" | "final" }
  | { kind: "transientMessage"; text: string }
  | { kind: "passiveContextWindow"; tokens: number }
  | { kind: "steer"; text: string }
  | { kind: "flushFrame" }
  | { kind: "completeTurn" }
  | { kind: "failOrCancelTurn"; method: "turn/failed" | "turn/cancelled" }
  | { kind: "compactOrRewind"; method: "thread/compacted" | "thread/rewound" }
  | { kind: "threadStatus"; status: "active" | "idle" }
  | { kind: "completeAgentMessage"; msgId: string; text: string }
  | { kind: "startNextTurn" }
  | { kind: "reload"; catchUp: boolean }
  | { kind: "switchBackground"; backToMain: boolean }
  | { kind: "unopenedDelta"; deltaKind: "command" | "fileChange" | "reasoning" };

type Scenario = {
  withLoadedHistory: boolean;
  ops: StreamOp[];
};

const cmdIdArb = fc.constantFrom("cmd-a", "cmd-b");
const reasonIdArb = fc.constantFrom("reason-a", "reason-b");
const fcIdArb = fc.constantFrom("fc-a", "fc-b");
const msgIdArb = fc.constantFrom("msg-a", "msg-b");

const streamOpArb: fc.Arbitrary<StreamOp> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("startCommand" as const), cmdId: cmdIdArb }) },
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("commandDelta" as const),
      cmdId: cmdIdArb,
      delta: fc.constantFrom("a", "bc\n", "line\n", ""),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("completeCommand" as const),
      cmdId: cmdIdArb,
      includeOutput: fc.boolean(),
    }),
  },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("startReasoning" as const), reasonId: reasonIdArb }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("reasoningPart" as const),
      reasonId: reasonIdArb,
      summaryIndex: fc.constantFrom(0, 1),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("reasoningSummaryDelta" as const),
      reasonId: reasonIdArb,
      summaryIndex: fc.constantFrom(0, 1),
      delta: fc.constantFrom("Plan ", "step ", ""),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("reasoningTextDelta" as const),
      reasonId: reasonIdArb,
      contentIndex: fc.constantFrom(0, 1),
      delta: fc.constantFrom("thought ", "detail ", ""),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("completeReasoning" as const),
      reasonId: reasonIdArb,
      includePayload: fc.boolean(),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("fileChangeDelta" as const),
      fcId: fcIdArb,
      delta: fc.constantFrom(
        "Success. Updated the following files:\n",
        "M src/a.ts\n",
        "A src/b.ts\n",
        "D src/b.ts\n",
        "M src/",
        "c.ts\n",
      ),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("fileChangePatch" as const),
      fcId: fcIdArb,
      paths: fc.constantFrom(["src/a.ts"], ["src/a.ts", "src/b.ts"], ["src/b.ts"]),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("agentDelta" as const),
      msgId: msgIdArb,
      delta: fc.constantFrom("Hello ", "world."),
      phase: fc.constantFrom(undefined, "commentary" as const, "final" as const),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("transientMessage" as const),
      text: fc.constantFrom("Working...", ""),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("passiveContextWindow" as const),
      tokens: fc.constantFrom(1_000, 2_000, 3_000),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("steer" as const),
      text: fc.constantFrom("Steer note"),
    }),
  },
  { weight: 5, arbitrary: fc.constant({ kind: "flushFrame" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "completeTurn" as const }) },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("failOrCancelTurn" as const),
      method: fc.constantFrom("turn/failed" as const, "turn/cancelled" as const),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("compactOrRewind" as const),
      method: fc.constantFrom("thread/compacted" as const, "thread/rewound" as const),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("threadStatus" as const),
      status: fc.constantFrom("active" as const, "idle" as const),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("completeAgentMessage" as const),
      msgId: msgIdArb,
      text: fc.constantFrom("Final reply.", "Done."),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "startNextTurn" as const }) },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("reload" as const),
      catchUp: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("switchBackground" as const),
      backToMain: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("unopenedDelta" as const),
      deltaKind: fc.constantFrom("command" as const, "fileChange" as const, "reasoning" as const),
    }),
  },
);

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  withLoadedHistory: fc.boolean(),
  ops: fc.array(streamOpArb, { minLength: 4, maxLength: 28, size: "max" }),
});

function buildThread(id: string): NavigationThreadSummary {
  return {
    id,
    title: `MBT ${id}`,
    titleSource: "explicit",
    source: "codex",
    linkedDirectories: [],
    inbox: { inInbox: false },
    updatedAt: 1_000,
  };
}

function projectComparableEntry(entry: AppServerThreadEntry) {
  if (entry.type === "activity") {
    return {
      type: entry.type,
      id: entry.id,
      status: entry.status,
      summary: entry.summary,
      turnId: entry.turn?.id,
      details: entry.details.map((detail) => ({
        id: detail.id,
        kind: detail.kind,
        label: detail.label,
        path: detail.path,
        status: detail.status,
        output: detail.command?.output,
        exitCode: detail.command?.exitCode,
        fileDiff: detail.fileDiff,
      })),
    };
  }
  if (entry.type === "reasoning") {
    return {
      type: entry.type,
      id: entry.id,
      status: entry.status,
      turnId: entry.turn?.id,
      summary: entry.summary,
      content: entry.content,
    };
  }
  if (entry.type === "message") {
    return {
      type: entry.type,
      id: entry.id,
      role: entry.role,
      phase: entry.phase,
      turnId: entry.turn?.id,
      text: entry.text,
    };
  }
  return { type: entry.type, id: entry.id };
}

function projectSnapshot(session: ReturnType<typeof useThreadSessionState>) {
  // Inspect the warm tail via segmentedTranscriptDisplay when segmented so our
  // oracle assertion itself never materializes lazy loadedHistory pages.
  const segments = segmentedTranscriptDisplay(session.entries);
  const visibleEntries = segments ? segments.tail : session.entries;
  return {
    segmented: Boolean(segments),
    totalLength: session.entries.length,
    entries: visibleEntries.map(projectComparableEntry),
    pendingAssistant: session.pendingAssistantMessage
      ? projectComparableEntry(session.pendingAssistantMessage)
      : undefined,
  };
}

type FrameController = {
  frames: Map<number, FrameRequestCallback>;
  flushAll: () => void;
};

function createInstanceFrameController(): {
  controller: FrameController;
  install: () => void;
} {
  const frames = new Map<number, FrameRequestCallback>();
  let nextId = 0;
  const controller: FrameController = {
    frames,
    flushAll: () => {
      while (frames.size > 0) {
        const pending = [...frames.values()];
        frames.clear();
        act(() => {
          for (const callback of pending) {
            callback(16);
          }
        });
      }
    },
  };
  const install = () => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const id = ++nextId;
      frames.set(id, callback);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames.delete(id);
    });
  };
  return { controller, install };
}

async function replayScenario(scenario: Scenario): Promise<void> {
  // Pin wall-clock progression deterministically so both coalesced and eager hooks
  // see identical timestamps for every event.
  let logicalNow = 10_000;
  vi.spyOn(Date, "now").mockImplementation(() => logicalNow);

  const mainThread = buildThread("thread-main");
  const bgThread = buildThread("thread-bg");
  const unopenedThread = buildThread("thread-unopened");

  let olderPageIdReads = 0;
  const buildOlderHistoryPage = (countIdReads: boolean): AppServerThreadEntry[] =>
    Array.from({ length: 12 }, (_, index) => {
      const raw: AppServerThreadMessageEntry = {
        type: "message",
        id: `older-hist-${index}`,
        role: index % 2 === 0 ? "user" : "assistant",
        ...(index % 2 === 1 ? { phase: "final" as const } : {}),
        text: `Older ${index}`,
        createdAt: 1_000 + index * 10,
        turn: { id: `turn-old-${Math.floor(index / 2)}`, status: "completed" },
      };
      if (!countIdReads) {
        return raw;
      }
      return new Proxy(raw, {
        get(target, property, receiver) {
          if (property === "id") {
            olderPageIdReads += 1;
          }
          return Reflect.get(target, property, receiver);
        },
      });
    });
  const coalescedOlderHistoryPage = buildOlderHistoryPage(true);
  const eagerOlderHistoryPage = buildOlderHistoryPage(false);

  const initialTailHistory: AppServerThreadEntry[] = [
    {
      type: "message",
      id: "hist-u-0",
      role: "user",
      text: "Initial prompt",
      createdAt: 5_000,
      turn: { id: "turn-hist-0", status: "completed" },
    },
    {
      type: "message",
      id: "hist-a-0",
      role: "assistant",
      phase: "final",
      text: "Initial answer",
      createdAt: 5_010,
      turn: { id: "turn-hist-0", status: "completed" },
    },
  ];

  // Shared replay state so both coalesced and eager hooks read identical snapshots.
  let replayEntries: AppServerThreadEntry[] = [...initialTailHistory];

  const makeApi = (olderPage: AppServerThreadEntry[]) => {
    let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
    const api: DesktopApi = {
      onAgentEvent: (listener) => {
        emit = listener;
        return () => undefined;
      },
      readThread: async ({ backend, threadId, before }) => {
        if (threadId !== mainThread.id) {
          return {
            backend: backend ?? "codex",
            threadId,
            fetchedAt: logicalNow,
            replay: {
              entries: [],
              messages: [],
              pagination: { supportsPagination: false, hasPreviousPage: false },
            },
          };
        }
        if (before === "cursor-older") {
          return {
            backend: backend ?? "codex",
            threadId,
            fetchedAt: logicalNow,
            replay: {
              entries: olderPage,
              messages: [],
              pagination: { supportsPagination: true, hasPreviousPage: false },
            },
          };
        }
        return {
          backend: backend ?? "codex",
          threadId,
          fetchedAt: logicalNow,
          replay: {
            entries: replayEntries,
            messages: [],
            pagination: scenario.withLoadedHistory
              ? {
                  supportsPagination: true,
                  hasPreviousPage: true,
                  previousCursor: "cursor-older",
                }
              : { supportsPagination: false, hasPreviousPage: false },
          },
        };
      },
    };
    return { api, getEmit: () => emit };
  };

  // Mount the coalesced hook (Subject Under Test) and the eager hook (Differential Oracle),
  // each with its own controlled rAF queue.
  const coalescedFrames = createInstanceFrameController();
  const eagerFrames = createInstanceFrameController();

  const coalescedApi = makeApi(coalescedOlderHistoryPage);
  const eagerApi = makeApi(eagerOlderHistoryPage);

  coalescedFrames.install();
  const coalescedHook = renderHook(
    ({ active }: { active: NavigationThreadSummary }) =>
      useThreadSessionState({ desktopApi: coalescedApi.api, thread: active }),
    { initialProps: { active: mainThread } },
  );
  await waitFor(() => expect(coalescedHook.result.current.response?.threadId).toBe(mainThread.id));

  eagerFrames.install();
  const eagerHook = renderHook(
    ({ active }: { active: NavigationThreadSummary }) =>
      useThreadSessionState({ desktopApi: eagerApi.api, thread: active }),
    { initialProps: { active: mainThread } },
  );
  await waitFor(() => expect(eagerHook.result.current.response?.threadId).toBe(mainThread.id));

  try {
    if (scenario.withLoadedHistory) {
      coalescedFrames.install();
      await act(async () => {
        await coalescedHook.result.current.loadOlder();
      });
      eagerFrames.install();
      await act(async () => {
        await eagerHook.result.current.loadOlder();
      });
      expect(segmentedTranscriptDisplay(coalescedHook.result.current.entries)).toBeDefined();
    }

    const emitBoth = (notification: AppServerNotification, flushEager = true) => {
      logicalNow += 1;
      coalescedFrames.install();
      act(() => {
        coalescedApi.getEmit()({ backend: "codex", notification });
      });
      eagerFrames.install();
      act(() => {
        eagerApi.getEmit()({ backend: "codex", notification });
      });
      if (flushEager) {
        eagerFrames.controller.flushAll();
      }
    };

    let turnCounter = 1;
    let currentTurnId = `turn-${turnCounter}`;
    let activeIsMain = true;
    let loadedHistoryActive = scenario.withLoadedHistory;
    const startedCommands = new Set<string>();
    const completedCommands = new Set<string>();
    const startedReasoning = new Set<string>();
    const completedReasoning = new Set<string>();
    const expectedCmdOutput = new Map<string, string>();
    const expectedReasoningSummary = new Map<string, string[]>();
    const expectedReasoningContent = new Map<string, string[]>();

    // Start initial turn on main thread.
    emitBoth({
      method: "turn/started",
      params: { threadId: mainThread.id, turn: { id: currentTurnId, status: "inProgress" } },
    });

    olderPageIdReads = 0;

    for (const [stepIndex, op] of scenario.ops.entries()) {
      switch (op.kind) {
        case "startCommand": {
          const id = `${currentTurnId}:${op.cmdId}`;
          if (startedCommands.has(id)) {
            continue;
          }
          startedCommands.add(id);
          expectedCmdOutput.set(id, "");
          emitBoth({
            method: "item/started",
            params: {
              threadId: mainThread.id,
              turnId: currentTurnId,
              item: {
                id,
                type: "commandExecution",
                command: `run ${op.cmdId}`,
                status: "inProgress",
              },
            },
          });
          break;
        }
        case "commandDelta": {
          const id = `${currentTurnId}:${op.cmdId}`;
          if (startedCommands.has(id) && !completedCommands.has(id) && op.delta) {
            expectedCmdOutput.set(id, `${expectedCmdOutput.get(id) ?? ""}${op.delta}`);
          }
          emitBoth({
            method: "item/commandExecution/outputDelta",
            params: {
              threadId: mainThread.id,
              turnId: currentTurnId,
              itemId: id,
              delta: op.delta,
            },
          });
          break;
        }
        case "completeCommand": {
          const id = `${currentTurnId}:${op.cmdId}`;
          if (!startedCommands.has(id) || completedCommands.has(id)) {
            continue;
          }
          completedCommands.add(id);
          const output = expectedCmdOutput.get(id) ?? "";
          emitBoth({
            method: "item/completed",
            params: {
              threadId: mainThread.id,
              turnId: currentTurnId,
              item: {
                id,
                type: "commandExecution",
                command: `run ${op.cmdId}`,
                status: "completed",
                exitCode: 0,
                ...(op.includeOutput ? { aggregatedOutput: output } : {}),
              },
            },
          });
          break;
        }
        case "startReasoning": {
          const id = `${currentTurnId}:${op.reasonId}`;
          if (startedReasoning.has(id) || completedReasoning.has(id)) {
            continue;
          }
          startedReasoning.add(id);
          expectedReasoningSummary.set(id, []);
          expectedReasoningContent.set(id, []);
          emitBoth({
            method: "item/started",
            params: {
              threadId: mainThread.id,
              turnId: currentTurnId,
              item: { id, type: "reasoning", summary: [], content: [] },
            },
          });
          break;
        }
        case "reasoningPart": {
          const id = `${currentTurnId}:${op.reasonId}`;
          if (!completedReasoning.has(id)) {
            const parts = expectedReasoningSummary.get(id) ?? [];
            while (parts.length <= op.summaryIndex) parts.push("");
            expectedReasoningSummary.set(id, parts);
          }
          emitBoth({
            method: "item/reasoning/summaryPartAdded",
            params: {
              threadId: mainThread.id,
              turnId: currentTurnId,
              itemId: id,
              summaryIndex: op.summaryIndex,
            },
          });
          break;
        }
        case "reasoningSummaryDelta": {
          const id = `${currentTurnId}:${op.reasonId}`;
          if (!completedReasoning.has(id)) {
            const parts = expectedReasoningSummary.get(id) ?? [];
            if (op.delta.length > 0 || op.summaryIndex >= parts.length) {
              while (parts.length <= op.summaryIndex) parts.push("");
              parts[op.summaryIndex] = `${parts[op.summaryIndex] ?? ""}${op.delta}`;
              expectedReasoningSummary.set(id, parts);
            }
          }
          emitBoth({
            method: "item/reasoning/summaryTextDelta",
            params: {
              threadId: mainThread.id,
              turnId: currentTurnId,
              itemId: id,
              summaryIndex: op.summaryIndex,
              delta: op.delta,
            },
          });
          break;
        }
        case "reasoningTextDelta": {
          const id = `${currentTurnId}:${op.reasonId}`;
          if (!completedReasoning.has(id)) {
            const parts = expectedReasoningContent.get(id) ?? [];
            if (op.delta.length > 0 || op.contentIndex >= parts.length) {
              while (parts.length <= op.contentIndex) parts.push("");
              parts[op.contentIndex] = `${parts[op.contentIndex] ?? ""}${op.delta}`;
              expectedReasoningContent.set(id, parts);
            }
          }
          emitBoth({
            method: "item/reasoning/textDelta",
            params: {
              threadId: mainThread.id,
              turnId: currentTurnId,
              itemId: id,
              contentIndex: op.contentIndex,
              delta: op.delta,
            },
          });
          break;
        }
        case "completeReasoning": {
          const id = `${currentTurnId}:${op.reasonId}`;
          if (completedReasoning.has(id)) {
            continue;
          }
          completedReasoning.add(id);
          const summary = expectedReasoningSummary.get(id) ?? [];
          const content = expectedReasoningContent.get(id) ?? [];
          emitBoth({
            method: "item/completed",
            params: {
              threadId: mainThread.id,
              turnId: currentTurnId,
              item: {
                id,
                type: "reasoning",
                summary: op.includePayload ? summary : [],
                content: op.includePayload ? content : [],
              },
            },
          });
          break;
        }
        case "fileChangeDelta": {
          const id = `${currentTurnId}:${op.fcId}`;
          emitBoth({
            method: "item/fileChange/outputDelta",
            params: {
              threadId: mainThread.id,
              turnId: currentTurnId,
              itemId: id,
              delta: op.delta,
            },
          });
          break;
        }
        case "fileChangePatch": {
          const id = `${currentTurnId}:${op.fcId}`;
          emitBoth({
            method: "item/fileChange/patchUpdated",
            params: {
              threadId: mainThread.id,
              turnId: currentTurnId,
              itemId: id,
              changes: op.paths.map((filePath) => ({
                path: filePath,
                kind: { type: "update" },
                diff: `@@ -1 +1 @@\n-old\n+new-${stepIndex}\n`,
              })),
            },
          });
          break;
        }
        case "agentDelta": {
          const id = `${currentTurnId}:${op.msgId}`;
          emitBoth({
            method: "item/agentMessage/delta",
            params: {
              threadId: mainThread.id,
              turnId: currentTurnId,
              itemId: id,
              delta: op.delta,
              ...(op.phase ? { phase: op.phase } : {}),
            },
          });
          break;
        }
        case "transientMessage": {
          emitBoth({
            method: "item/transientMessage/updated",
            params: {
              threadId: mainThread.id,
              turnId: currentTurnId,
              itemId: `${currentTurnId}:transient`,
              role: "assistant",
              phase: "commentary",
              text: op.text,
            },
          });
          break;
        }
        case "passiveContextWindow": {
          emitBoth({
            method: "thread/contextWindow/updated",
            params: {
              threadId: mainThread.id,
              usedTokens: op.tokens,
              modelContextWindow: 200_000,
            },
          });
          break;
        }
        case "steer": {
          if (!activeIsMain) {
            continue;
          }
          logicalNow += 1;
          // Use deterministic math.random for matching optimistic IDs across both hooks.
          const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.123456);
          coalescedFrames.install();
          act(() => {
            coalescedHook.result.current.addOptimisticUserMessage(op.text, [], currentTurnId);
          });
          eagerFrames.install();
          act(() => {
            eagerHook.result.current.addOptimisticUserMessage(op.text, [], currentTurnId);
          });
          randomSpy.mockRestore();
          eagerFrames.controller.flushAll();
          break;
        }
        case "flushFrame": {
          coalescedFrames.install();
          coalescedFrames.controller.flushAll();
          if (activeIsMain && scenario.withLoadedHistory) {
            if (loadedHistoryActive) {
              expect(segmentedTranscriptDisplay(coalescedHook.result.current.entries)).toBeDefined();
            }
            expect(olderPageIdReads).toBe(0);
          }
          if (activeIsMain) {
            expect({
              step: `${stepIndex}:flushFrame`,
              coalesced: projectSnapshot(coalescedHook.result.current),
            }).toEqual({
              step: `${stepIndex}:flushFrame`,
              coalesced: projectSnapshot(eagerHook.result.current),
            });
          }
          break;
        }
        case "completeTurn": {
          emitBoth({
            method: "turn/completed",
            params: {
              threadId: mainThread.id,
              turnId: currentTurnId,
              turn: { id: currentTurnId, status: "completed", output: [] },
            },
          });
          if (activeIsMain) {
            expect({
              step: `${stepIndex}:completeTurn`,
              coalesced: projectSnapshot(coalescedHook.result.current),
            }).toEqual({
              step: `${stepIndex}:completeTurn`,
              coalesced: projectSnapshot(eagerHook.result.current),
            });
          }
          break;
        }
        case "failOrCancelTurn": {
          emitBoth(
            op.method === "turn/failed"
              ? {
                  method: "turn/failed",
                  params: {
                    threadId: mainThread.id,
                    turnId: currentTurnId,
                    turn: {
                      id: currentTurnId,
                      status: "failed",
                      error: { message: "synthetic failure" },
                    },
                  },
                }
              : {
                  method: "turn/cancelled",
                  params: {
                    threadId: mainThread.id,
                    turnId: currentTurnId,
                    turn: {
                      id: currentTurnId,
                      status: "cancelled",
                    },
                  },
                },
          );
          if (activeIsMain) {
            expect({
              step: `${stepIndex}:${op.method}`,
              coalesced: projectSnapshot(coalescedHook.result.current),
            }).toEqual({
              step: `${stepIndex}:${op.method}`,
              coalesced: projectSnapshot(eagerHook.result.current),
            });
          }
          break;
        }
        case "compactOrRewind": {
          // Compaction keeps the loaded history; a rewind discards it.
          if (op.method === "thread/rewound") {
            loadedHistoryActive = false;
          }
          emitBoth(
            op.method === "thread/compacted"
              ? {
                  method: "thread/compacted",
                  params: {
                    threadId: mainThread.id,
                  },
                }
              : {
                  method: "thread/rewound",
                  params: {
                    threadId: mainThread.id,
                    updatedAt: logicalNow,
                  },
                },
          );
          if (activeIsMain) {
            expect({
              step: `${stepIndex}:${op.method}`,
              coalesced: projectSnapshot(coalescedHook.result.current),
            }).toEqual({
              step: `${stepIndex}:${op.method}`,
              coalesced: projectSnapshot(eagerHook.result.current),
            });
          }
          break;
        }
        case "threadStatus": {
          emitBoth({
            method: "thread/status/changed",
            params: {
              threadId: mainThread.id,
              status: { type: op.status },
            },
          });
          break;
        }
        case "completeAgentMessage": {
          const id = `${currentTurnId}:${op.msgId}`;
          emitBoth({
            method: "item/completed",
            params: {
              threadId: mainThread.id,
              turnId: currentTurnId,
              item: {
                id,
                type: "agentMessage",
                phase: "final",
                text: op.text,
              },
            },
          });
          break;
        }
        case "startNextTurn": {
          turnCounter += 1;
          currentTurnId = `turn-${turnCounter}`;
          emitBoth({
            method: "turn/started",
            params: { threadId: mainThread.id, turn: { id: currentTurnId, status: "inProgress" } },
          });
          break;
        }
        case "reload": {
          if (!activeIsMain) {
            continue;
          }
          if (op.catchUp) {
            // Publish completed commands and reasoning items into the authoritative replay snapshot.
            const caughtUpEntries: AppServerThreadEntry[] = [...initialTailHistory];
            for (const cmdId of completedCommands) {
              caughtUpEntries.push({
                type: "activity",
                id: `replay-${cmdId}`,
                summary: "Ran command",
                status: "completed",
                turn: { id: cmdId.split(":")[0]!, status: "completed" },
                details: [
                  {
                    id: cmdId,
                    kind: "command",
                    label: `run ${cmdId.split(":")[1]!}`,
                    status: "completed",
                    command: {
                      displayCommand: `run ${cmdId.split(":")[1]!}`,
                      output: expectedCmdOutput.get(cmdId) ?? "",
                      exitCode: 0,
                    },
                  },
                ],
              });
            }
            replayEntries = caughtUpEntries;
          }
          coalescedFrames.install();
          await act(async () => {
            await coalescedHook.result.current.reload();
          });
          eagerFrames.install();
          await act(async () => {
            await eagerHook.result.current.reload();
          });
          expect({
            step: `${stepIndex}:reload`,
            coalesced: projectSnapshot(coalescedHook.result.current),
          }).toEqual({
            step: `${stepIndex}:reload`,
            coalesced: projectSnapshot(eagerHook.result.current),
          });
          break;
        }
        case "switchBackground": {
          if (op.backToMain === activeIsMain) {
            continue;
          }
          const target = op.backToMain ? mainThread : bgThread;
          activeIsMain = op.backToMain;
          coalescedFrames.install();
          coalescedHook.rerender({ active: target });
          eagerFrames.install();
          eagerHook.rerender({ active: target });
          if (activeIsMain) {
            // Selecting main thread flushes any buffered deltas immediately.
            expect({
              step: `${stepIndex}:switchMain`,
              coalesced: projectSnapshot(coalescedHook.result.current),
            }).toEqual({
              step: `${stepIndex}:switchMain`,
              coalesced: projectSnapshot(eagerHook.result.current),
            });
          }
          break;
        }
        case "unopenedDelta": {
          const framesBefore = coalescedFrames.controller.frames.size;
          coalescedFrames.install();
          act(() => {
            if (op.deltaKind === "command") {
              coalescedApi.getEmit()({
                backend: "codex",
                notification: {
                  method: "item/commandExecution/outputDelta",
                  params: {
                    threadId: unopenedThread.id,
                    turnId: "turn-unopened",
                    itemId: "cmd-unopened",
                    delta: "should-not-buffer\n",
                  },
                },
              });
            } else if (op.deltaKind === "fileChange") {
              coalescedApi.getEmit()({
                backend: "codex",
                notification: {
                  method: "item/fileChange/outputDelta",
                  params: {
                    threadId: unopenedThread.id,
                    turnId: "turn-unopened",
                    itemId: "fc-unopened",
                    delta: "Success. Updated the following files:\nM src/leaked.ts\n",
                  },
                },
              });
            } else {
              coalescedApi.getEmit()({
                backend: "codex",
                notification: {
                  method: "item/reasoning/summaryTextDelta",
                  params: {
                    threadId: unopenedThread.id,
                    turnId: "turn-unopened",
                    itemId: "reason-unopened",
                    summaryIndex: 0,
                    delta: "should-not-buffer",
                  },
                },
              });
            }
          });
          // Unopened background thread deltas must never schedule a new animation frame.
          expect(coalescedFrames.controller.frames.size).toBe(framesBefore);
          break;
        }
      }
    }

    // Return to main thread, flush any remaining frames, and assert final parity + SegmentedArray invariant.
    if (!activeIsMain) {
      coalescedFrames.install();
      coalescedHook.rerender({ active: mainThread });
      eagerFrames.install();
      eagerHook.rerender({ active: mainThread });
    }
    coalescedFrames.install();
    coalescedFrames.controller.flushAll();
    eagerFrames.install();
    eagerFrames.controller.flushAll();

    if (scenario.withLoadedHistory) {
      if (loadedHistoryActive) {
        expect(segmentedTranscriptDisplay(coalescedHook.result.current.entries)).toBeDefined();
      }
      expect(olderPageIdReads).toBe(0);
    }

    expect({
      step: "final",
      coalesced: projectSnapshot(coalescedHook.result.current),
    }).toEqual({
      step: "final",
      coalesced: projectSnapshot(eagerHook.result.current),
    });

    // Verify unopened background thread never leaked a cached session with entries.
    coalescedFrames.install();
    coalescedHook.rerender({ active: unopenedThread });
    await waitFor(() =>
      expect(coalescedHook.result.current.response?.threadId).toBe(unopenedThread.id),
    );
    expect(coalescedHook.result.current.entries).toEqual([]);
    coalescedFrames.install();
    coalescedHook.unmount();
    expect(coalescedFrames.controller.frames.size).toBe(0);
    eagerFrames.install();
    eagerHook.unmount();
  } finally {
    coalescedFrames.install();
    coalescedHook.unmount();
    eagerFrames.install();
    eagerHook.unmount();
  }
}

// Shrunk counterexample from MBT seed -249001589 (run 58):
// Concatenating separate `item/fileChange/outputDelta` notifications with
// `join("")` spliced lines lacking trailing newlines (`"M src/"` +
// `"Success. Updated the following files:\n"`) into a corrupted path and
// diverged from per-delta `parseFileChangeOutput` IDs.
const fileChangeNoTrailingNewlineSplice: Scenario = {
  withLoadedHistory: false,
  ops: [
    { kind: "fileChangeDelta", fcId: "fc-a", delta: "Success. Updated the following files:\n" },
    { kind: "fileChangeDelta", fcId: "fc-a", delta: "M src/" },
    { kind: "fileChangeDelta", fcId: "fc-a", delta: "Success. Updated the following files:\n" },
    { kind: "commandDelta", cmdId: "cmd-a", delta: "a" },
    { kind: "transientMessage", text: "Working..." },
    { kind: "commandDelta", cmdId: "cmd-a", delta: "a" },
  ],
};

// Multi-file sequential deltas without trailing newlines must not splice paths together.
const fileChangeAdjacentPathsNoNewline: Scenario = {
  withLoadedHistory: true,
  ops: [
    { kind: "fileChangeDelta", fcId: "fc-a", delta: "M src/a.ts" },
    { kind: "fileChangeDelta", fcId: "fc-a", delta: "M src/b.ts" },
    { kind: "fileChangeDelta", fcId: "fc-a", delta: "M src/c.ts" },
    { kind: "flushFrame" },
  ],
};

describe("useThreadSessionState streaming delta coalescing model", () => {
  it("does not splice separate fileChange outputDelta chunks lacking trailing newlines", () =>
    replayScenario(fileChangeNoTrailingNewlineSplice));

  it("matches eager fileChange parsing across adjacent chunks with loadedHistory", () =>
    replayScenario(fileChangeAdjacentPathsNoNewline));

  it("matches eager frame-by-frame processing and preserves SegmentedArray + unopened isolation across generated streams", async () => {
    await fc.assert(fc.asyncProperty(scenarioArb, replayScenario), {
      numRuns: 5,
    });
  });
});
