import "@testing-library/jest-dom/vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import fc from "fast-check";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerReadThreadResponse,
  AppServerThreadActivityDetail,
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
  AppServerThreadTurnMetadata,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { afterEach, expect, it, vi } from "vitest";
import { summarizeActivityStatus } from "../../features/thread-detail/live-transcript-activity";
import { buildTranscriptRenderItems } from "../../features/thread-detail/transcript-render-items";
import type { DesktopApi } from "../desktop-api";
import { useThreadSessionState } from "../useThreadSessionState";

// A running Codex turn as Codex App Server streams and replays it.
// The promise under test: while a Codex turn runs across wrapped commands,
// unwrapped commandActions (read, search, unknown), failed/cancelled commands,
// MCP tool calls, mid-turn thread/read snapshots, commentary, and compactions:
// 1. Every tool appears once across the transcript (never duplicated between a
//    replay row and a leftover `live-tools-*` bucket).
// 2. Contiguous tool calls between two boundaries (commentary or compaction)
//    render as one activity group in `buildTranscriptRenderItems`, never split
//    into adjacent tool groups after a mid-turn `thread/read`.
// 3. A live or coalesced group of shell commands summarizes as `Ran N commands`
//    rather than `Used N tools`.

type ToolKind =
  | "wrapped_cmd"
  | "unwrapped_read"
  | "unwrapped_search"
  | "unwrapped_unknown"
  | "mcp_tool";

type TerminalStatus = "completed" | "failed" | "cancelled";

type StoredTool = {
  kind: "tool";
  id: string;
  toolKind: ToolKind;
  status: "in_progress" | TerminalStatus;
  command?: string;
  path?: string;
  query?: string;
  toolName?: string;
};

type StoredEntry =
  | { kind: "user"; id: string; text: string; createdAt: number }
  | { kind: "commentary"; id: string; text: string }
  | { kind: "compaction"; id: string; createdAt: number }
  | StoredTool;

const ACTIVE_TURN = "turn-1";

function buildThread(updatedAt: number, id = "thread-1"): NavigationThreadSummary {
  return {
    id,
    title: "Codex thread",
    titleSource: "explicit",
    summary: "",
    source: "codex",
    linkedDirectories: [],
    inbox: { inInbox: false },
    updatedAt,
  };
}

/**
 * Models Codex App Server's real wire/replay asymmetry:
 * - Live notifications (`item/started`, `item/completed`) always carry bare
 *   `item.id`.
 * - Replay (`summarizeActivityItems` in owner-core) emits bare `item.id` for
 *   Token Miser-wrapped commands and MCP tools, but `${item.id}-1` for every
 *   unwrapped `commandExecution` with `commandActions` (including `read`,
 *   `search`, and `unknown`), omits `detail.command` for `read`/`search`, and
 *   strips shell wrappers with `-lc` (legacy) or `-c`.
 */
class CodexThreadSimulation {
  private readonly items: StoredEntry[] = [];
  private readonly toolsById = new Map<string, StoredTool>();
  readonly startedAt = 1_793_150_000_000;
  now = 1_793_150_000_000;
  emit: (event: AgentEvent) => void = () => undefined;

  private send(method: string, params: Record<string, unknown>): void {
    this.emit({ backend: "codex", notification: { method, params } } as AgentEvent);
  }

  private turnMeta(): AppServerThreadTurnMetadata {
    return { id: ACTIVE_TURN, status: "in_progress", startedAt: this.startedAt };
  }

  startTurn(): void {
    this.items.push({
      kind: "user",
      id: "user-1",
      text: "Check protocol gaps",
      createdAt: this.startedAt,
    });
    this.send("turn/started", {
      threadId: "thread-1",
      turn: { id: ACTIVE_TURN, status: "inProgress", startedAt: this.startedAt },
    });
  }

  private wireItem(tool: StoredTool): Record<string, unknown> {
    const wireStatus = tool.status === "in_progress" ? "inProgress" : tool.status;
    if (tool.toolKind === "mcp_tool") {
      return {
        type: "mcpToolCall",
        id: tool.id,
        server: "pwragent",
        tool: tool.toolName ?? "resource_checkout_status",
        status: wireStatus,
        arguments: {},
        ...(tool.status === "completed" ? { result: { content: [{ type: "text", text: "ok" }] } } : {}),
        ...(tool.status === "failed" ? { error: { message: "boom" } } : {}),
      };
    }
    if (tool.toolKind === "unwrapped_read") {
      return {
        type: "commandExecution",
        id: tool.id,
        command: `/bin/zsh -c "sed -n '1,40p' ${tool.path}"`,
        commandActions: [{ type: "read", path: tool.path }],
        status: wireStatus,
      };
    }
    if (tool.toolKind === "unwrapped_search") {
      return {
        type: "commandExecution",
        id: tool.id,
        command: `/bin/zsh -c "rg -n '${tool.query}' ${tool.path}"`,
        commandActions: [{ type: "search", query: tool.query, path: tool.path }],
        status: wireStatus,
      };
    }
    if (tool.toolKind === "unwrapped_unknown") {
      return {
        type: "commandExecution",
        id: tool.id,
        command: `/bin/zsh -c "${tool.command}"`,
        commandActions: [{ type: "unknown", command: tool.command }],
        status: wireStatus,
        ...(tool.status === "failed" ? { exitCode: 1 } : tool.status === "completed" ? { exitCode: 0 } : {}),
      };
    }
    return {
      type: "commandExecution",
      id: tool.id,
      command: tool.command,
      status: wireStatus,
      ...(tool.status === "failed" ? { exitCode: 1 } : tool.status === "completed" ? { exitCode: 0 } : {}),
    };
  }

  startTool(id: string, toolKind: ToolKind, index: number): void {
    this.now += 1_000;
    const tool: StoredTool = {
      kind: "tool",
      id,
      toolKind,
      status: "in_progress",
      command: toolKind === "unwrapped_unknown"
        ? `rg 'FAIL' .local/run-${index}.log\necho done-${index}`
        : `cmd-${index} --check`,
      path: `src/file-${index % 2}.ts`,
      query: `gap-${index}`,
      toolName: `tool_${index}`,
    };
    this.items.push(tool);
    this.toolsById.set(id, tool);
    this.send("item/started", {
      threadId: "thread-1",
      turnId: ACTIVE_TURN,
      item: this.wireItem(tool),
    });
  }

  finishTool(id: string, status: TerminalStatus): void {
    const tool = this.toolsById.get(id);
    if (!tool || tool.status !== "in_progress") return;
    this.now += 500;
    tool.status = status;
    this.send("item/completed", {
      threadId: "thread-1",
      turnId: ACTIVE_TURN,
      item: this.wireItem(tool),
    });
  }

  commentary(id: string): void {
    this.now += 1_000;
    const text = `Progress update ${id}`;
    this.items.push({ kind: "commentary", id, text });
    this.send("item/agentMessage/delta", {
      threadId: "thread-1",
      turnId: ACTIVE_TURN,
      itemId: id,
      delta: text,
    });
    this.send("item/completed", {
      threadId: "thread-1",
      turnId: ACTIVE_TURN,
      item: { id, type: "agentMessage", phase: "commentary", text },
    });
  }

  compaction(id: string): void {
    this.now += 1_000;
    this.items.push({ kind: "compaction", id, createdAt: this.now });
    this.send("item/completed", {
      threadId: "thread-1",
      turnId: ACTIVE_TURN,
      item: { id, type: "contextCompaction" },
    });
    this.send("thread/compacted", { threadId: "thread-1", turnId: ACTIVE_TURN });
  }

  read(): AppServerReadThreadResponse {
    const turn = this.turnMeta();
    const entries: AppServerThreadEntry[] = [];
    let pendingTools: StoredTool[] = [];

    const flushTools = (): void => {
      if (pendingTools.length === 0) return;
      const details: AppServerThreadActivityDetail[] = [];
      const readPaths = new Set<string>();
      let searches = 0;
      let commandsRun = 0;
      let toolCalls = 0;
      for (const tool of pendingTools) {
        if (tool.toolKind === "unwrapped_read") {
          readPaths.add(tool.path!);
          details.push({
            id: `${tool.id}-1`,
            kind: "read",
            label: `Read ${tool.path!.split("/").at(-1)}`,
            path: tool.path,
            status: tool.status,
          });
        } else if (tool.toolKind === "unwrapped_search") {
          searches += 1;
          details.push({
            id: `${tool.id}-1`,
            kind: "read",
            label: `Searched "${tool.query}"`,
            path: tool.path,
            status: tool.status,
          });
        } else if (tool.toolKind === "unwrapped_unknown") {
          commandsRun += 1;
          // Intentionally mirrors pre-fix client.ts: `${id}-1` and `/bin/zsh -c`
          // left unstripped so renderer reconciliation cannot rely on command text.
          details.push({
            id: `${tool.id}-1`,
            kind: "command",
            label: tool.command!.split("\n")[0]!,
            command: {
              displayCommand: `/bin/zsh -c "${tool.command!.replace(/\s+/g, " ")}"`,
              rawCommand: `/bin/zsh -c "${tool.command}"`,
            },
            status: tool.status,
          });
        } else if (tool.toolKind === "mcp_tool") {
          toolCalls += 1;
          details.push({
            id: tool.id,
            kind: "command",
            label: `Used MCP pwragent/${tool.toolName}`,
            command: {
              displayCommand: `pwragent/${tool.toolName}()`,
              rawCommand: `pwragent/${tool.toolName}`,
              source: "tool",
            },
            status: tool.status,
          });
        } else {
          commandsRun += 1;
          details.push({
            id: tool.id,
            kind: "command",
            label: tool.command!,
            command: {
              displayCommand: tool.command!,
              rawCommand: tool.command!,
            },
            status: tool.status,
          });
        }
      }
      const parts: string[] = [];
      if (readPaths.size > 0 || searches > 0) {
        const exp: string[] = [];
        if (readPaths.size > 0) exp.push(`${readPaths.size} file${readPaths.size === 1 ? "" : "s"}`);
        if (searches > 0) exp.push(`${searches} search${searches === 1 ? "" : "es"}`);
        parts.push(`Explored ${exp.join(", ")}`);
      }
      if (commandsRun > 0) parts.push(`Ran ${commandsRun} command${commandsRun === 1 ? "" : "s"}`);
      if (toolCalls > 0) parts.push(`Used ${toolCalls} tool${toolCalls === 1 ? "" : "s"}`);
      const status = details.some((detail) => detail.status === "failed")
        ? "failed"
        : details.some((detail) => detail.status === "in_progress")
          ? "in_progress"
          : details.some((detail) => detail.status === "cancelled")
            ? "cancelled"
            : "completed";
      entries.push({
        type: "activity",
        id: `activity-${pendingTools[0]!.id}`,
        summary: parts.join(" · "),
        status,
        details,
        turn,
      });
      pendingTools = [];
    };

    for (const item of this.items) {
      if (item.kind === "tool") {
        pendingTools.push(item);
        continue;
      }
      flushTools();
      if (item.kind === "user") {
        entries.push({
          type: "message",
          id: item.id,
          role: "user",
          text: item.text,
          createdAt: item.createdAt,
          turn,
        });
      } else if (item.kind === "commentary") {
        entries.push({
          type: "message",
          id: item.id,
          role: "assistant",
          phase: "commentary",
          text: item.text,
          turn,
        });
      } else if (item.kind === "compaction") {
        entries.push({
          type: "activity",
          id: `context-compaction-${item.id}`,
          summary: "Compacted context",
          status: "completed",
          createdAt: item.createdAt,
          details: [{ id: item.id, kind: "read", label: "Compacted context", status: "completed" }],
          turn,
        });
      }
    }
    flushTools();

    const messages = entries
      .filter((entry): entry is AppServerThreadMessageEntry => entry.type === "message")
      .map(({ type: _type, ...message }) => message);
    return {
      backend: "codex",
      fetchedAt: this.now,
      threadId: "thread-1",
      threadStatus: "active",
      replay: {
        entries,
        messages,
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    };
  }
}

type Command =
  | { kind: "runTool"; toolKind: ToolKind; finish?: TerminalStatus }
  | { kind: "finishOpen"; pick: number; status: TerminalStatus }
  | { kind: "commentary" }
  | { kind: "compaction" }
  | { kind: "read" }
  | { kind: "holdReads" }
  | { kind: "deliverReads" };

const toolKindArb: fc.Arbitrary<ToolKind> = fc.constantFrom(
  "wrapped_cmd",
  "unwrapped_read",
  "unwrapped_search",
  "unwrapped_unknown",
  "mcp_tool",
);
const terminalStatusArb: fc.Arbitrary<TerminalStatus> = fc.constantFrom(
  "completed",
  "failed",
  "cancelled",
);

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("runTool" as const),
      toolKind: toolKindArb,
      finish: fc.option(terminalStatusArb, { nil: undefined }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("finishOpen" as const),
      pick: fc.nat(5),
      status: terminalStatusArb,
    }),
  },
  { weight: 2, arbitrary: fc.constant({ kind: "commentary" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "compaction" as const }) },
  { weight: 3, arbitrary: fc.constant({ kind: "read" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "holdReads" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "deliverReads" as const }) },
);

const scenarioArb = fc.array(commandArb, { minLength: 4, maxLength: 22, size: "max" });

function canonicalToolId(
  detailId: string,
  expectedTools: ReadonlyMap<string, unknown>,
): string {
  if (expectedTools.has(detailId)) {
    return detailId;
  }
  const stripped = detailId.replace(/-1$/, "");
  return expectedTools.has(stripped) ? stripped : detailId;
}

function isPlainToolActivity(entry: AppServerThreadEntry): entry is AppServerThreadActivityEntry {
  return (
    entry.type === "activity"
    && !entry.id.startsWith("context-compaction-")
    && !entry.tone
    && !entry.detailsRef
  );
}

async function replay(commands: Command[]): Promise<void> {
  const sim = new CodexThreadSimulation();
  vi.spyOn(Date, "now").mockImplementation(() => sim.now);
  let holding = false;
  const held: Array<{
    snapshot: AppServerReadThreadResponse;
    resolve: (value: AppServerReadThreadResponse) => void;
  }> = [];
  const readThread = vi.fn(async (params: { threadId: string }) => {
    if (params.threadId !== "thread-1") {
      return {
        backend: "codex" as const,
        fetchedAt: sim.now,
        threadId: params.threadId,
        threadStatus: "idle" as const,
        replay: {
          entries: [],
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      };
    }
    const snapshot = sim.read();
    if (!holding) {
      return snapshot;
    }
    return await new Promise<AppServerReadThreadResponse>((resolve) => {
      held.push({ snapshot, resolve });
    });
  });
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => {
      sim.emit = listener;
      return () => undefined;
    },
    readThread,
  };
  const { result, unmount } = renderHook(
    ({ thread }) => useThreadSessionState({ desktopApi, thread }),
    { initialProps: { thread: buildThread(1_000) } },
  );
  const settle = async () => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  };
  const step = async (fn: () => void) => {
    act(fn);
    await settle();
  };
  const triggerRead = async () => {
    const callsBefore = readThread.mock.calls.filter(
      ([request]) => request.threadId === "thread-1",
    ).length;
    if (holding) {
      act(() => {
        void result.current.reload();
      });
      await settle();
    } else {
      await act(async () => {
        await result.current.reload();
      });
      await settle();
    }
    const callsAfter = readThread.mock.calls.filter(
      ([request]) => request.threadId === "thread-1",
    ).length;
    expect(callsAfter).toBeGreaterThan(callsBefore);
  };
  const deliver = async () => {
    for (const { snapshot, resolve } of held.splice(0)) {
      await act(async () => {
        resolve(snapshot);
      });
    }
    await settle();
  };

  const expectedTools = new Map<string, { kind: ToolKind; status: "in_progress" | TerminalStatus; segment: number }>();
  const openIds: string[] = [];
  let segment = 0;
  let nextId = 0;
  const trace: string[] = [];

  const check = (label: string) => {
    const rawEntries = result.current.entries.filter((entry) => entry.turn?.id === ACTIVE_TURN);
    const renderItems = buildTranscriptRenderItems({
      entries: result.current.entries,
      backend: "codex",
      activeTurnId: ACTIVE_TURN,
      activeTurnStartedAt: sim.startedAt,
      now: sim.now + 120_000,
    });
    const renderedEntries = renderItems.flatMap((item) =>
      item.type === "workPhaseGroup"
        ? item.entries
        : item.type === "entry"
          ? [item.entry]
          : [],
    ).filter((entry) => entry.turn?.id === ACTIVE_TURN);

    const describe = (entries: AppServerThreadEntry[]) =>
      entries
        .map((entry) =>
          entry.type === "activity"
            ? `${entry.id}("${entry.summary}")[${entry.details.map((d) => `${d.id}:${d.status}`).join(",")}]`
            : `${entry.type}:${entry.id}`,
        )
        .join("\n  ");

    const context = `${label}\ntrace:\n  ${trace.join("\n  ")}\nraw:\n  ${describe(rawEntries)}\nrendered:\n  ${describe(renderedEntries)}`;

    // 1. Every tool appears once across rendered entries with its latest status,
    //    and no row mixes tools from different commentary/compaction segments.
    const seenToolIds: string[] = [];
    const renderedStatuses: Record<string, string | undefined> = {};
    for (const entry of renderedEntries) {
      if (!isPlainToolActivity(entry)) continue;
      expect(
        entry.status,
        `activity status mismatch on ${entry.id} in ${context}`,
      ).toBe(summarizeActivityStatus(entry.details));
      const segmentsInRow = new Set<number>();
      for (const detail of entry.details) {
        const canonical = canonicalToolId(detail.id, expectedTools);
        const expected = expectedTools.get(canonical);
        if (expected) {
          seenToolIds.push(canonical);
          renderedStatuses[canonical] = detail.status;
          segmentsInRow.add(expected.segment);
        }
      }
      expect(
        segmentsInRow.size,
        `mixed segments in ${entry.id} in ${context}`,
      ).toBeLessThanOrEqual(1);
    }
    expect(seenToolIds.length, `duplicate or missing tools in ${context}`).toBe(expectedTools.size);
    expect(new Set(seenToolIds), `tool set mismatch in ${context}`).toEqual(new Set(expectedTools.keys()));
    expect(renderedStatuses, `tool status mismatch in ${context}`).toEqual(
      Object.fromEntries(
        [...expectedTools.entries()].map(([id, info]) => [id, info.status]),
      ),
    );

    // 2. No two plain tool activity entries are directly adjacent in the rendered transcript.
    for (let index = 1; index < renderedEntries.length; index += 1) {
      const prev = renderedEntries[index - 1]!;
      const curr = renderedEntries[index]!;
      expect(
        isPlainToolActivity(prev) && isPlainToolActivity(curr),
        `split adjacent tool groups (${prev.id} -> ${curr.id}) in ${context}`,
      ).toBe(false);
    }

    // 3. A rendered plain tool activity containing only >=2 shell commands summarizes as "Ran N commands".
    for (const entry of renderedEntries) {
      if (!isPlainToolActivity(entry) || entry.details.length < 2) continue;
      const allShellCommands = entry.details.every((detail) => {
        const info = expectedTools.get(canonicalToolId(detail.id, expectedTools));
        return info?.kind === "wrapped_cmd" || info?.kind === "unwrapped_unknown";
      });
      if (allShellCommands) {
        expect(entry.summary, `shell command group wording in ${context}`).toBe(
          `Ran ${entry.details.length} commands`,
        );
      }
    }
  };

  try {
    await waitFor(() => {
      expect(result.current.response?.threadId).toBe("thread-1");
    });
    await step(() => sim.startTurn());

    for (const [index, cmd] of commands.entries()) {
      switch (cmd.kind) {
        case "runTool": {
          const id = `exec-${nextId++}`;
          trace.push(`${index}: runTool ${id} ${cmd.toolKind} ${cmd.finish ?? "open"}`);
          expectedTools.set(id, { kind: cmd.toolKind, status: "in_progress", segment });
          await step(() => sim.startTool(id, cmd.toolKind, nextId));
          if (cmd.finish) {
            expectedTools.set(id, { kind: cmd.toolKind, status: cmd.finish, segment });
            await step(() => sim.finishTool(id, cmd.finish!));
          } else {
            openIds.push(id);
          }
          break;
        }
        case "finishOpen": {
          if (openIds.length === 0) continue;
          const [id] = openIds.splice(cmd.pick % openIds.length, 1);
          const prev = expectedTools.get(id!)!;
          trace.push(`${index}: finishOpen ${id} ${cmd.status}`);
          expectedTools.set(id!, { ...prev, status: cmd.status });
          await step(() => sim.finishTool(id!, cmd.status));
          break;
        }
        case "commentary": {
          const id = `msg-${nextId++}`;
          trace.push(`${index}: commentary ${id}`);
          segment += 1;
          await step(() => sim.commentary(id));
          break;
        }
        case "compaction": {
          const id = `cmp-${nextId++}`;
          trace.push(`${index}: compaction ${id}`);
          segment += 1;
          await step(() => sim.compaction(id));
          break;
        }
        case "read": {
          trace.push(`${index}: read`);
          await triggerRead();
          break;
        }
        case "holdReads": {
          if (holding) continue;
          trace.push(`${index}: holdReads`);
          holding = true;
          break;
        }
        case "deliverReads": {
          if (!holding) continue;
          trace.push(`${index}: deliverReads (${held.length})`);
          holding = false;
          await deliver();
          break;
        }
      }
      check(`step ${index} (${cmd.kind})`);
    }
    if (holding) {
      holding = false;
      trace.push("end: deliverReads");
      await deliver();
    }
    await triggerRead();
    check("final");
  } finally {
    unmount();
    vi.restoreAllMocks();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

it("does not leave a duplicate Explored row for unwrapped commandActions reads after mid-turn read", () =>
  replay([
    { kind: "compaction" },
    { kind: "runTool", toolKind: "wrapped_cmd", finish: "completed" },
    { kind: "runTool", toolKind: "unwrapped_read", finish: "completed" },
    { kind: "runTool", toolKind: "mcp_tool", finish: "completed" },
    { kind: "commentary" },
    { kind: "read" },
  ]));

it("does not leave zombie duplicate live-tools rows for failed, cancelled, or unwrapped unknown commands", () =>
  replay([
    { kind: "runTool", toolKind: "wrapped_cmd", finish: "completed" },
    { kind: "runTool", toolKind: "wrapped_cmd", finish: "failed" },
    { kind: "runTool", toolKind: "wrapped_cmd", finish: "cancelled" },
    { kind: "runTool", toolKind: "unwrapped_unknown", finish: "completed" },
    { kind: "commentary" },
    { kind: "read" },
  ]));

it("coalesces new live tools into the preceding replay activity after a mid-turn read without splitting", () =>
  replay([
    { kind: "runTool", toolKind: "wrapped_cmd", finish: "completed" },
    { kind: "runTool", toolKind: "wrapped_cmd", finish: "completed" },
    { kind: "read" },
    { kind: "runTool", toolKind: "wrapped_cmd", finish: "completed" },
    { kind: "runTool", toolKind: "wrapped_cmd", finish: "completed" },
    { kind: "runTool", toolKind: "wrapped_cmd", finish: "completed" },
  ]));

// Shrunk counterexample caught by fast-check on pre-fix code: an in-progress
// commandActions search present in both replay (`${id}-1`) and live (`${id}`).
it("deduplicates an in-progress commandActions tool present in both replay and live", () =>
  replay([
    { kind: "commentary" },
    { kind: "compaction" },
    { kind: "read" },
    { kind: "runTool", toolKind: "unwrapped_search", finish: undefined },
  ]));

// Shrunk counterexample caught by 50-run MBT: a background command started
// before commentary, hydrated as in_progress by a mid-turn read, then
// completing after commentary before another command starts.
it("updates an in-progress replayed background command in place when it completes after commentary", () =>
  replay([
    { kind: "runTool", toolKind: "wrapped_cmd", finish: undefined },
    { kind: "commentary" },
    { kind: "read" },
    { kind: "finishOpen", pick: 0, status: "completed" },
    { kind: "runTool", toolKind: "wrapped_cmd", finish: undefined },
    { kind: "compaction" },
    { kind: "read" },
  ]));

// Regression for P1 finding #1: an in-progress commandActions item replayed as
// `${id}-1` that subsequently finishes must not be pruned back to in_progress.
it("preserves terminal status updates for in-progress replayed commandActions items", () =>
  replay([
    { kind: "runTool", toolKind: "unwrapped_read", finish: undefined },
    { kind: "runTool", toolKind: "unwrapped_unknown", finish: undefined },
    { kind: "read" },
    { kind: "finishOpen", pick: 0, status: "completed" },
    { kind: "finishOpen", pick: 0, status: "failed" },
  ]));

// Regression for P1 finding #2: completing an earlier replayed background tool
// while a new live-tools-* tail is open must not displace that tail or split
// subsequent live tools into two adjacent live-tools-* groups.
it("keeps subsequent live tools in one group when an earlier replayed command finishes mid-tail", () =>
  replay([
    { kind: "runTool", toolKind: "wrapped_cmd", finish: undefined },
    { kind: "commentary" },
    { kind: "read" },
    { kind: "runTool", toolKind: "wrapped_cmd", finish: "completed" },
    { kind: "finishOpen", pick: 0, status: "completed" },
    { kind: "runTool", toolKind: "wrapped_cmd", finish: "completed" },
  ]));

it("keeps active Codex tool groups deduplicated and unsplit across mid-turn reads", async () => {
  await fc.assert(fc.asyncProperty(scenarioArb, replay), {
    numRuns: 5,
  });
});
