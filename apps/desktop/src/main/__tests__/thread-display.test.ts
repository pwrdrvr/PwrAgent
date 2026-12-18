import { expect, it } from "vitest";
import {
  emptyTokenMiserGateAccountingTotals,
  totalTokenMiserGateAccountings,
} from "@pwragent/shared/token-miser-savings-summary";
import {
  type AppServerReadThreadRequest,
  type AppServerReadThreadResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import { type ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import { type ThreadSubAgentSummary } from "@pwragent/shared/contracts/navigation";
import { type AgentEvent } from "@pwragent/shared/contracts/agent";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import { archiveCoordinatorStandIn } from "./helpers/archive-coordinator-stand-in";
import { usageLedgerStandIn } from "./helpers/usage-ledger-stand-in";
import { projectThreadDisplay, readThreadSubAgentPanel } from "../app-server/thread-display";
import { mockSubAgentReads } from "./helpers/mock-sub-agent-store";
import { projectThreadDisplayEvent } from "../app-server/thread-display-events";
import { conditionalThreadRead } from "../app-server/conditional-thread-read";

function line(index: number): ThreadUsageLineRecord {
  return {
    backend: "codex", threadId: "fixture", usageLineId: "line-" + index, turnId: "turn-" + index,
    scope: "turn", source: "live", status: "finalized", turnUsageAttributed: true,
    provider: "openai", model: "gpt-5.5", currency: "USD", priceStatus: "priced",
    createdAt: 1_800_000_000_000 + index * 1000, startedAt: 1_800_000_000_000 + index * 1000,
    completedAt: 1_800_000_000_999 + index * 1000,
    inputTokens: 100, uncachedInputTokens: 100, cachedInputTokens: 0,
    outputTokens: 10, reasoningOutputTokens: 0, totalTokens: 110,
    uncachedInputCostMicros: 500, cachedInputCostMicros: 0, outputCostMicros: 100, totalCostMicros: 600,
  };
}
function snapshot(count: number): AppServerReadThreadResponse {
  const visible = { type: "message" as const, role: "assistant" as const, id: "visible-message", text: "Visible answer", turn: { id: "turn-0", status: "completed" as const, startedAt: line(0).startedAt, completedAt: line(0).completedAt } };
  return {
    backend: "codex", threadId: "fixture", fetchedAt: 1_800_100_000_000,
    replay: { entries: [visible], messages: [visible], lastAssistantMessage: visible.text, pagination: { supportsPagination: true, hasPreviousPage: true, previousCursor: "older" } },
    pricing: { lines: Array.from({ length: count }, (_, index) => line(index)), summaries: [] },
    toolAccounting: {
      alerts: [], summaries: [], invocations: [],
      tokenMiser: { interceptionCount: count, originalCharacters: count * 1000, baselineParentTokens: count * 250, replacementTokens: count * 25, retrievedTokens: 0, estimatedParentTokensSaved: count * 225,
        codeMode: {
          callCount: count, commandCellCount: null, directCommandCellCount: null, dispatchClusterCount: null,
          multiInvocationClusterCount: null, largestDispatchCluster: null, nestedCommandInvocationCount: null,
          patchCellCount: null, otherCellCount: null, pollingCellCount: null,
          directCount: count, summarizedCount: 0, passThroughCount: 0, retrievalCount: 0, capturedNestedInvocationCount: null,
          observations: Array.from({ length: count }, (_, index) => ({
            observationId: "observation-" + index, turnId: "turn-" + index, callId: "call-" + index, cellId: "cell-" + index,
            createdAt: line(index).createdAt, outputCharacters: 10, maxOutputTokens: 1000, scriptStatus: "completed",
            retrieval: false, capturedNestedInvocationCount: null, disposition: "direct",
            script: "raw code that is not a display field",
          })),
        },
      },
    },
  };
}

it("keeps initial display bytes independent of historical accounting and sends transcript text once", () => {
  const small = projectThreadDisplay(snapshot(10), { threadId: "fixture", display: { resource: "transcript" } });
  const large = projectThreadDisplay(snapshot(10_000), { threadId: "fixture", display: { resource: "transcript" } });
  const encoded = JSON.stringify(large);
  expect(encoded.match(/Visible answer/g)).toHaveLength(1);
  expect(large.pricing).toBeUndefined();
  expect(large.toolAccounting).toBeUndefined();
  expect(large.replay.messages).toEqual([]);
  expect(large.replay.entries.some((entry) => entry.type === "activity" && entry.summary.startsWith("Turn usage:"))).toBe(true);
  expect(encoded).not.toContain("usageLineId");
  expect(encoded).not.toContain("raw code");
  expect(Buffer.byteLength(encoded)).toBeLessThan(8_000);
  expect(Buffer.byteLength(encoded) - Buffer.byteLength(JSON.stringify(small))).toBeLessThan(300);
  expect(large.display?.pricing.summary?.totalCostMicros).toBe(6_000_000);
});

it("pages owner-prepared pricing rows while keeping totals over the full history", () => {
  const data = snapshot(45);
  const first = projectThreadDisplay(data, { threadId: "fixture", display: { resource: "pricing", limit: 20 } });
  const second = projectThreadDisplay(data, { threadId: "fixture", display: { resource: "pricing", limit: 20, cursor: first.display?.nextCursor } });
  const third = projectThreadDisplay(data, { threadId: "fixture", display: { resource: "pricing", limit: 20, cursor: second.display?.nextCursor } });
  expect([first, second, third].map((page) => page.display?.pricingPage?.rows.length)).toEqual([20, 20, 5]);
  expect(third.display?.nextCursor).toBeUndefined();
  expect(second.display?.pricingPage?.summary?.totalCostMicros).toBe(27_000);
  expect(first.display?.pricingPage?.rows[0]?.lineTotals?.runningCostMicros).toBe(27_000);
  expect(second.display?.pricingPage?.rows[0]?.lineTotals?.runningCostMicros).toBe(15_000);
  expect(() => projectThreadDisplay(snapshot(46), { threadId: "fixture", display: { resource: "pricing", cursor: first.display?.nextCursor } })).toThrow(/history changed/);
});

it("revalidates a transcript when only undisplayed overlay or ledger metadata changed", () => {
  const data = snapshot(2);
  const request = { threadId: "fixture", display: { resource: "transcript" as const } };
  // The registry passes the complete overlay object, not just the fields in
  // projectThreadDisplay's parameter type. Selected-thread enrichment changes it.
  const overlay = { reasoningEffort: "high", lastSeenAt: 100, updatedAt: 200 };
  const first = conditionalThreadRead(projectThreadDisplay(data, request, overlay), "");
  const next = snapshot(2);
  next.fetchedAt += 1_000;
  next.toolAccounting!.tokenMiser!.codeMode!.observations![0]!.script = "Different internal accounting evidence";
  const updatedOverlay = { ...overlay, lastSeenAt: 300, updatedAt: 400 };
  const repeated = conditionalThreadRead(projectThreadDisplay(next, request, updatedOverlay), first.replayRevision);
  expect(repeated.unchanged).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(repeated))).toBeLessThan(400);

  next.replay.entries[0] = { type: "message", id: "visible-message", role: "assistant", text: "Changed answer" };
  expect(conditionalThreadRead(projectThreadDisplay(next, request, overlay), first.replayRevision).unchanged).not.toBe(true);
});

it("sends a large plain-text message once without dropping attachment parts", () => {
  const data = snapshot(0);
  const text = "Contrived federation log line: request completed.\n".repeat(8_000);
  data.replay.entries = [{ type: "message", id: "log", role: "user", text, parts: [{ type: "text", text }] }];
  data.replay.messages = [];
  const projected = projectThreadDisplay(data, { threadId: "fixture", display: { resource: "transcript" } });
  expect(projected.replay.entries[0]).toMatchObject({ text, parts: undefined });
  expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThan(Buffer.byteLength(JSON.stringify(data)) * 0.51);
  expect(data.replay.entries[0]!.type === "message" && data.replay.entries[0]!.parts).toEqual([{ type: "text", text }]);

  const parts = [{ type: "text" as const, text }, { type: "file" as const, name: "capture.log", mimeType: "text/plain" }];
  data.replay.entries = [{ type: "message", id: "file", role: "user", text, parts }];
  expect(projectThreadDisplay(data, { threadId: "fixture", display: { resource: "transcript" } }).replay.entries[0]).toMatchObject({ text, parts });
});

it("defers completed provider activity bodies only for a viewer that can resolve them", () => {
  const data = snapshot(0);
  const output = "Full command output\n".repeat(20_000);
  const activity = {
    type: "activity" as const, id: "activity-command", summary: "Ran a command", status: "completed" as const,
    itemIds: ["command"],
    turn: { id: "turn", status: "completed" as const },
    details: [{ id: "command", kind: "command" as const, label: "test", command: { displayCommand: "pnpm test", rawCommand: "bash -c pnpm test", output } }],
  };
  data.replay.entries = [activity];
  data.replay.messages = [];
  const request = { threadId: "fixture", display: { resource: "transcript" as const, deferActivityDetails: true } };
  const projected = projectThreadDisplay(data, request);
  expect(projected.replay.entries[0]).toMatchObject({ summary: activity.summary,
    detailsRef: { threadId: "fixture", backend: "codex", entryId: activity.id, turnId: "turn", itemIds: ["command"] },
    details: [{ id: "command", kind: "command", label: "test", command: { output: undefined, rawCommand: undefined } }],
  });
  expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThan(2_000);
  expect(activity.details[0]!.command.output).toBe(output);
  expect(projectThreadDisplay(data, { threadId: "fixture", display: { resource: "transcript" } }).replay.entries[0]).toMatchObject({ details: activity.details });
  for (const inline of [
    { ...activity, turn: undefined },
    { ...activity, turn: { id: "turn", status: "in_progress" as const } },
    { ...activity, id: "codex-environment-setup" },
    { ...activity, summary: "test", details: [{ ...activity.details[0]!, command: { ...activity.details[0]!.command, rawCommand: "pwragent.read_thread" } }] },
  ]) {
    expect(projectThreadDisplay({ ...data, replay: { ...data.replay, entries: [inline] } }, request).replay.entries[0]).not.toHaveProperty("detailsRef");
  }
  // Untitled dynamic tool calls are expandable now, so a run of thread reads
  // carries every result. Only a lone read draws its chip from the result
  // and stays inline; a run defers like any other activity.
  const read = (id: string) => ({ ...activity.details[0]!, id, command: { ...activity.details[0]!.command, rawCommand: "pwragent/read_thread" } });
  expect(projectThreadDisplay({ ...data, replay: { ...data.replay, entries: [{ ...activity, details: [read("one"), read("two")] }] } }, request).replay.entries[0])
    .toMatchObject({ detailsRef: { entryId: activity.id }, details: [{ command: { output: undefined } }, { command: { output: undefined } }] });
  // A replayed lone read summarizes as "Used 1 tool", so it draws no chip
  // and has no reason to carry its result inline.
  expect(projectThreadDisplay({ ...data, replay: { ...data.replay, entries: [{ ...activity, details: [read("one")] }] } }, request).replay.entries[0])
    .toHaveProperty("detailsRef");
  const fileDiff = { kind: "update" as const, diff: "+changed line", additions: 1, removals: 0 };
  const withEdits = { ...activity, details: [...activity.details, { id: "edit", kind: "write" as const, label: "Edited file", fileDiff }] };
  const projectedEdits = projectThreadDisplay({ ...data, replay: { ...data.replay, entries: [withEdits] } }, request).replay.entries[0];
  expect(projectedEdits).toMatchObject({ detailsRef: { entryId: activity.id }, details: [{ command: { output: undefined } }, { fileDiff }] });
});

it.each(["send_message_to_thread", "steer_thread"])("keeps the live %s receipt intact on deferred replay", (tool) => {
  const data = snapshot(0);
  const command = {
    rawCommand: `pwragent/${tool}`,
    displayCommand: JSON.stringify({ threadId: "worker", prompt: "Check each task. ".repeat(200) }),
    output: JSON.stringify({ threadId: "worker", disposition: "queued", position: 2, queueBlocker: "review_auto_fix" }),
  };
  data.replay.entries = [{
    type: "activity", id: "activity-receipt", summary: tool, status: "completed", itemIds: ["call"],
    turn: { id: "turn", status: "completed" },
    details: [{ id: "call", kind: "command", label: tool, status: "completed", command }],
  }];
  const project = (deferActivityDetails: boolean) => projectThreadDisplay(data, {
    threadId: "fixture", display: { resource: "transcript", deferActivityDetails },
  }).replay.entries[0];
  const live = project(false);
  expect(live).toMatchObject({ details: [{ command }] });
  expect(project(true)).toEqual(live);
});

it("bounds collapsed failure diagnostics and references only omitted bodies", () => {
  const data = snapshot(0);
  const failure = (output: string, displayCommand = "test") => ({
    id: "failed", kind: "command" as const, label: "test", status: "failed" as const,
    command: { displayCommand, exitCode: 7, output },
  });
  const project = (details: ReturnType<typeof failure>[]) => {
    data.replay.entries = [{ type: "activity", id: "activity-failed", summary: "Failed", details,
      turn: { id: "turn", status: "completed" }, status: "failed" }];
    const response = projectThreadDisplay(data, { threadId: "fixture", display: { resource: "transcript", deferActivityDetails: true } });
    return response.replay.entries.find((entry) => entry.type === "activity")!;
  };
  const diagnostic = "💥build output\n".repeat(4_096) + "final diagnostic";
  const large = project([failure(diagnostic)]);
  expect(large.details[0].command).toMatchObject({ exitCode: 7, outputDeferred: true });
  expect(large.details[0].command?.output).not.toContain("�");
  expect(large.details[0].command?.output).toMatch(/final diagnostic$/);
  expect(Buffer.byteLength(large.details[0].command!.output!)).toBeLessThanOrEqual(1_024);
  expect(large.detailsRef?.entryId).toBe(large.id);
  expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThan(2_048);
  expect(data.replay.entries[0]).toMatchObject({ details: [failure(diagnostic)] });
  // Many small diagnostics cross the group threshold without omitting any body.
  const small = project(Array.from({ length: 32 }, (_, i) => ({ ...failure("short error".repeat(8)), id: String(i) })));
  expect(small.detailsRef).toBeUndefined();
  expect(small.details[0].command?.output).toBe("short error".repeat(8));
});

it("defers settled reasoning bodies across Codex, Claude, and ACP while keeping transcript page size O(1) in body length", () => {
  for (const backend of ["codex", "claude", "acp:grok"] as const) {
    const sizes: number[] = [];
    for (const repeatCount of [200, 800, 3_200]) {
      const data = snapshot(0);
      data.backend = backend;
      const hugeReasoning = `Step 1: Inspecting deferred reasoning payload.\n${"Reasoning trace line with details.\n".repeat(repeatCount)}`;
      const entries = Array.from({ length: 6 }, (_, index) => ({
        type: "reasoning" as const,
        id: `reason-${index}`,
        createdAt: 1_000 + index * 10,
        completedAt: 3_500 + index * 10,
        durationMs: 2_500,
        status: "completed" as const,
        summary: [],
        content: [hugeReasoning],
        turn: { id: `turn-${index}`, status: "completed" as const },
      }));
      data.replay.entries = entries;
      data.replay.messages = [];

      const deferred = projectThreadDisplay(data, {
        backend,
        threadId: "fixture",
        display: { resource: "transcript", deferReasoningBodies: true },
      });
      const serializedBytes = Buffer.byteLength(JSON.stringify(deferred), "utf8");
      sizes.push(serializedBytes);

      const first = deferred.replay.entries[0];
      expect(first).toMatchObject({
        type: "reasoning",
        id: "reason-0",
        status: "completed",
        createdAt: 1_000,
        completedAt: 3_500,
        durationMs: 2_500,
        summary: [],
        content: [],
        bodyDeferred: true,
        preview: "Step 1: Inspecting deferred reasoning payload. Reasoning trace line with details. Reasoning tra…",
        bodyRef: {
          backend,
          threadId: "fixture",
          turnId: "turn-0",
          entryId: "reason-0",
        },
      });
      // Original entry in memory must not be mutated.
      expect(entries[0]!.content).toEqual([hugeReasoning]);

      // Legacy viewers that omit deferReasoningBodies keep receiving full bodies.
      if (repeatCount === 200) {
        const legacy = projectThreadDisplay(data, {
          backend,
          threadId: "fixture",
          display: { resource: "transcript" },
        });
        expect(legacy.replay.entries[0]).toMatchObject({
          type: "reasoning",
          content: [hugeReasoning],
        });
        expect(legacy.replay.entries[0]).not.toHaveProperty("bodyDeferred");
      }
    }
    // Scaling invariant: growing reasoning bodies 16x keeps projected page size constant.
    expect(sizes[0]).toBeLessThan(4_000);
    expect(sizes[1]).toBe(sizes[0]);
    expect(sizes[2]).toBe(sizes[0]);
  }

  // Active/in-progress and empty reasoning entries stay inline.
  const data = snapshot(0);
  const inProgressEntry = {
    type: "reasoning" as const,
    id: "reason-live",
    status: "in_progress" as const,
    summary: [],
    content: ["Streaming live thought"],
    turn: { id: "turn-live", status: "in_progress" as const },
  };
  const activeTurnEntry = {
    type: "reasoning" as const,
    id: "reason-active-turn",
    status: "completed" as const,
    summary: [],
    content: ["Completed inside active turn"],
    turn: { id: "turn-active", status: "completed" as const },
  };
  const emptyEntry = {
    type: "reasoning" as const,
    id: "reason-empty",
    status: "completed" as const,
    summary: [],
    content: [],
    turn: { id: "turn-empty", status: "completed" as const },
  };
  data.replay.entries = [inProgressEntry, activeTurnEntry, emptyEntry];
  data.replay.messages = [];
  const projected = projectThreadDisplay(
    data,
    { threadId: "fixture", display: { resource: "transcript", deferReasoningBodies: true } },
    { activeTurnId: "turn-active" },
  );
  expect(projected.replay.entries[0]).toMatchObject({ content: ["Streaming live thought"] });
  expect(projected.replay.entries[0]).not.toHaveProperty("bodyDeferred");
  expect(projected.replay.entries[1]).toMatchObject({ content: ["Completed inside active turn"] });
  expect(projected.replay.entries[1]).not.toHaveProperty("bodyDeferred");
  expect(projected.replay.entries[2]).not.toHaveProperty("bodyDeferred");
});

it("returns a late usage correction only for the requested loaded turn", () => {
  const data = snapshot(1000);
  data.pricing!.lines[0]!.totalCostMicros = 9_000;
  const result = projectThreadDisplay({ ...data, replay: { ...data.replay, entries: [] } }, {
    threadId: "fixture", display: { resource: "accounting", turns: [{ id: "turn-0", status: "completed", completedAt: line(0).completedAt }] },
  });
  expect(result.replay.entries).toHaveLength(1);
  expect(result.replay.entries[0]).toMatchObject({ id: "live-turn-usage-turn-0", turn: { id: "turn-0" } });
  expect(JSON.stringify(result)).not.toContain("line-999");
  expect(result.pricing).toBeUndefined();
});

it("does not send a full ledger on the first accounting event", () => {
  const data = snapshot(1000);
  const event: AgentEvent = { backend: "codex", notification: { method: "thread/pricing/updated", params: { threadId: "fixture", pricing: data.pricing! } } };
  const result = projectThreadDisplayEvent(event);
  expect(result.notification.params).toMatchObject({ displayInvalidated: true, pricing: { lines: [], summaries: [] } });
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(300);
  expect(data.pricing!.lines).toHaveLength(1000);
});

it("keeps messages missing from the provider timeline and never includes transcript bodies in a panel page", () => {
  const data = snapshot(2);
  data.replay.messages.push({ id: "message-only", role: "user", text: "A message without a timeline entry" });
  const result = projectThreadDisplay(data, { threadId: "fixture", display: { resource: "transcript" } });
  expect(result.replay.entries).toContainEqual({ id: "message-only", role: "user", type: "message", text: "A message without a timeline entry" });
  const pricing = projectThreadDisplay(data, { threadId: "fixture", display: { resource: "pricing" } });
  expect(pricing.replay.entries).toEqual([]);
  expect(JSON.stringify(pricing)).not.toContain("Visible answer");
});

it("anchors a turn total after its turn's last row, including the turn reconciliation skips", () => {
  // Real clocks: the total was minted before Codex wrote the turn's final
  // reply (second-truncated completion) and before a late tool row arrived.
  // Reconciliation leaves the active turn alone, so only the anchor places it.
  const turn = { id: "turn-live", status: "in_progress" as const, startedAt: 1_800_000_000_000 };
  const entries = [
    { type: "message" as const, id: "user", role: "user" as const, text: "Go", createdAt: turn.startedAt, turn },
    { type: "activity" as const, id: "live-turn-usage-turn-live", summary: "Turn usage: 1,200 uncached in", status: "completed" as const, details: [], createdAt: turn.startedAt + 89_400, turn },
    { type: "activity" as const, id: "activity-exec", summary: "Ran 2 commands", status: "completed" as const, details: [], turn },
    { type: "message" as const, id: "final", role: "assistant" as const, phase: "final" as const, text: "Done", createdAt: turn.startedAt + 90_000, turn },
  ];
  const data: AppServerReadThreadResponse = {
    backend: "codex", threadId: "fixture", fetchedAt: 1_800_100_000_000,
    replay: { entries, messages: [], pagination: { supportsPagination: true, hasPreviousPage: false } },
    pricing: { lines: [], summaries: [] },
  };
  const result = projectThreadDisplay(data, { threadId: "fixture", display: { resource: "transcript" } }, { activeTurnId: turn.id });
  expect(result.replay.entries.map((entry) => entry.id)).toEqual([
    "user", "activity-exec", "final", "live-turn-usage-turn-live",
  ]);
});

it("selects one authoritative correction and completes stale running turn metadata", () => {
  const data = snapshot(2);
  data.pricing!.lines.push({ ...line(0), usageLineId: "new-authoritative", totalCostMicros: 1000 });
  const result = projectThreadDisplay(data, { threadId: "fixture", display: { resource: "accounting", turns: [{ id: "turn-0", status: "in_progress" }] } });
  expect(result.replay.entries).toHaveLength(1);
  expect(result.replay.entries[0]).toMatchObject({ turn: { id: "turn-0", status: "completed", durationMs: 999 } });
  expect(projectThreadDisplay(data, { threadId: "fixture", display: { resource: "accounting", turns: [{ id: "turn-0", status: "in_progress" }] } }, { activeTurnId: "turn-0" }).replay.entries).toEqual([]);
});

/** One `subagents` read as the owner serves it: the panel from `stored` and `live`, then the projection. */
async function readSubAgentsPage(
  data: AppServerReadThreadResponse,
  request: AppServerReadThreadRequest,
  stored: ThreadSubAgentSummary[],
  live: ThreadSubAgentSummary[] = [],
) {
  const reads = mockSubAgentReads(() => ({ backend: "codex", threadId: "fixture", subAgents: stored }) as never);
  const thread = { backend: "codex" as const, threadId: "fixture" };
  const subAgentPanel = await readThreadSubAgentPanel({
    demand: request.display!, now: data.fetchedAt, storedRevision: stored,
    live: { monitorIds: live.map((card) => card.monitorId), cards: live },
    reader: {
      counts: (read) => reads.readThreadSubAgentLensCounts({ ...thread, ...read }),
      page: (read) => reads.listThreadSubAgentLensPage({ ...thread, ...read }),
    },
  });
  return projectThreadDisplay(data, request, { subAgentPanel });
}

it("pages each sub-agent category independently with counts over its complete history", async () => {
  const data = snapshot(1);
  const agents = ["codex-native:", "system:token-miser:", "monitor:"].flatMap((prefix) => Array.from({ length: 23 }, (_, index) => ({
    monitorId: prefix + index, task: "Visible task", status: "running" as const, createdAt: data.fetchedAt - index, updatedAt: data.fetchedAt,
  })));
  const first = await readSubAgentsPage(data, { threadId: "fixture", display: { resource: "subagents", limit: 20 } }, agents);
  expect(first.display?.subAgentCounts).toEqual({ harness: 23, "token-miser": 23, pwragent: 23 });
  expect(first.display?.subAgentLens).toBe("harness");
  expect(first.display?.subAgents).toHaveLength(20);
  expect(first.display?.subAgents?.every((agent) => agent.monitorId.startsWith("codex-native:"))).toBe(true);
  const second = await readSubAgentsPage(data, { threadId: "fixture", display: { resource: "subagents", cursor: first.display?.nextCursor } }, agents);
  expect(second.display?.subAgents).toHaveLength(3);
  expect(second.display?.nextCursor).toBeUndefined();
  const tokenMiser = await readSubAgentsPage(data, { threadId: "fixture", display: { resource: "subagents", subAgentLens: "token-miser" } }, agents);
  expect(tokenMiser.display?.subAgents).toHaveLength(20);
  expect(tokenMiser.display?.subAgents?.every((agent) => agent.monitorId.startsWith("system:token-miser:"))).toBe(true);
  await expect(readSubAgentsPage(data, { threadId: "fixture", display: { resource: "subagents", subAgentLens: "token-miser", cursor: first.display?.nextCursor } }, agents)).rejects.toThrow(/history changed/);
});

it.each([3, 7, 20])("merges live cards into stored pages in order, %i per page", async (limit) => {
  const data = snapshot(1);
  const gate = (name: string, createdAt: number, task = "Stored gate"): ThreadSubAgentSummary => ({
    monitorId: `system:token-miser:${name}`, task, status: "success", createdAt, updatedAt: createdAt,
  });
  const stored = Array.from({ length: 30 }, (_, index) => gate(`stored-${String(index).padStart(2, "0")}`, 1_000 + index * 10));
  const live = [
    gate("live-newest", 2_000, "Live gate"),
    gate("live-a", 1_000 + 25 * 10 + 5, "Live gate"),
    gate("live-b", 1_000 + 4 * 10 - 5, "Live gate"),
    gate("live-oldest", 0, "Live gate"),
    // A stored gate whose live state replaces it.
    { ...stored[12]!, task: "Live gate" },
  ];
  const expected = [...stored.filter((card) => card.monitorId !== stored[12]!.monitorId), ...live]
    .sort((left, right) => right.createdAt - left.createdAt)
    .map((card) => [card.monitorId, card.task]);

  const seen: Array<[string, string]> = [];
  let cursor: string | undefined;
  do {
    const page = await readSubAgentsPage(data, { threadId: "fixture", display: { resource: "subagents", limit, cursor } }, stored, live);
    expect(page.display?.subAgentCounts).toEqual({ harness: 0, pwragent: 0, "token-miser": 34 });
    seen.push(...(page.display?.subAgents ?? []).map((card): [string, string] => [card.monitorId, card.task]));
    cursor = page.display?.nextCursor;
  } while (cursor);
  expect(seen).toEqual(expected);
});

it("places message-only provider content before its next timeline message", () => {
  const data = snapshot(1);
  data.replay.messages.unshift({ id: "missing-before", role: "user", text: "Earlier question" });
  const result = projectThreadDisplay(data, { threadId: "fixture", display: { resource: "transcript" } });
  expect(result.replay.entries.slice(0, 2).map((entry) => entry.id)).toEqual(["missing-before", "visible-message"]);
});


it("bounds Pricing reads with thousands of folded gates and keeps all group totals on the owner", () => {
  const data = snapshot(20);
  const parent = data.pricing!.lines[19]!;
  const gates = Array.from({ length: 1000 }, (_, index) => ({
    ...line(index), scope: "monitor" as const, source: "monitor" as const,
    usageLineId: `gate-${index}`, sourceItemId: `system:token-miser:${index}`, turnId: `helper-turn-${index}`,
  }));
  data.pricing!.lines.push(...gates);
  const subAgents: ThreadSubAgentSummary[] = gates.map((gate, index) => ({
    monitorId: gate.sourceItemId, parentTurnId: parent.turnId, monitorTurnId: gate.turnId,
    backend: "codex", agentName: "Token Miser", task: "Hidden helper task ".repeat(500),
    lastMessage: "Hidden helper output ".repeat(500), status: "success", createdAt: gate.createdAt, updatedAt: gate.completedAt!,
    monitorUsage: { summary: "Hidden usage summary", model: "gpt-5.6-luna", tokenUsage: { totalTokens: 110 } },
    tokenMiserAccounting: {
      currency: "USD", originalModel: "gpt-5.5", baselineParentTokens: 1000, baselineParentCostMicros: 500_000,
      gateModel: "gpt-5.6-luna", gateTotalTokens: 110, gateCostMicros: 600,
      revealedParentTokens: 100, revealedParentCostMicros: 1000,
      savingsMicros: index < 21 ? 200_000 : 1000,
    },
  }));
  const accounting = data.toolAccounting!.tokenMiser!;
  accounting.interceptions = Array.from({ length: 1100 }, (_, index) => ({
    objectId: `object-${index}`, toolUseId: `tool-${index}`, toolName: "exec", turnId: parent.turnId!, createdAt: 1,
    originalCharacters: 1000, baselineParentTokens: 250, replacementTokens: 25, retrievedTokens: 0, estimatedParentTokensSaved: 225,
    disposition: index < 1000 ? "summarized" : "passed_through",
    decisionSource: index < 1000 ? "helper" : "policy",
    summary: { summary: "Hidden decision evidence ".repeat(100), usefulDetails: [] },
  }));
  const request = { threadId: "fixture", display: { resource: "pricing" as const, deferPricingGates: true, limit: 20 } };
  const first = projectThreadDisplay(data, request, { pricingSubAgents: subAgents });
  const page = first.display!.pricingPage!;
  const group = page.rows.find((row) => row.line.usageLineId === parent.usageLineId)!;
  expect(page.rows).toHaveLength(20);
  expect(page.rows.every((row) => row.gates.length === 0)).toBe(true);
  expect(group).toMatchObject({ gatesDeferred: true, gateSummary: {
    gateCount: 1000, primaryCount: 21, smallCount: 979, unpricedCount: 0,
    count: 1100, helperDecisionCount: 1000, policyDecisionCount: 100,
    helperPassThroughCount: 0, policyPassThroughCount: 100, savingsMicros: 5_179_000,
  } });
  expect(page.summary!.totalCostMicros).toBe(612_000);
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(40_000);
  expect(JSON.stringify(first)).not.toContain("Hidden");
  const select = (filter: "primary" | "small", cursor?: string) => projectThreadDisplay(data, {
    ...request, display: { ...request.display, pricingGateGroup: { usageLineId: parent.usageLineId, filter }, cursor },
  }, { pricingSubAgents: subAgents });
  const primary = select("primary");
  const primaryMore = select("primary", primary.display!.nextCursor);
  expect(primary.display!.pricingPage!.rows).toHaveLength(20);
  expect(primaryMore.display!.pricingPage!.rows).toHaveLength(1);
  expect(primaryMore.display!.nextCursor).toBeUndefined();
  expect(primary.display!.pricingPage!.rows.every((row) => row.nested && !row.decisions && row.gates.length === 0)).toBe(true);
  expect(primary.display!.pricingPage!.rows[0]!.subAgent).toMatchObject({ preferredModel: "gpt-5.6-luna", completedAt: expect.any(Number) });
  expect(Buffer.byteLength(JSON.stringify(primary))).toBeLessThan(50_000);
  expect(JSON.stringify(primary)).not.toContain("Hidden");
  const small = select("small");
  expect(small.display!.pricingPage!.totalRows).toBe(979);
  expect(small.display!.pricingPage!.rows.every((row) => row.subAgent!.tokenMiserAccounting!.savingsMicros === 1000)).toBe(true);
  expect(() => select("small", primary.display!.nextCursor)).toThrow(/history changed/);
  expect(subAgents[0]!.task).toContain("Hidden");

  // Viewers predating deferred groups still receive usable inline cards, but
  // never the raw task/output/decision evidence that inflated the old payload.
  const inline = projectThreadDisplay(data, { threadId: "fixture", display: { resource: "pricing" } }, { pricingSubAgents: subAgents });
  expect(inline.display!.pricingPage!.rows.find((row) => row.line.usageLineId === parent.usageLineId)!.gates).toHaveLength(1000);
  expect(JSON.stringify(inline)).not.toContain("Hidden");

  // Gates can arrive before the parent turn has a usage row. Its orphan fold
  // uses the newest gate as an anchor and still pages every low-savings card
  // when none crosses the primary-card threshold.
  data.pricing!.lines = gates;
  const smallAgents = subAgents.map((agent) => ({ ...agent, tokenMiserAccounting: { ...agent.tokenMiserAccounting!, savingsMicros: 1000 } }));
  const orphan = projectThreadDisplay(data, request, { pricingSubAgents: smallAgents });
  expect(orphan.display!.pricingPage!.rows).toHaveLength(1);
  const anchor = orphan.display!.pricingPage!.rows[0]!;
  expect(anchor).toMatchObject({ orphan: true, gatesDeferred: true, gates: [], gateSummary: { primaryCount: 1000, smallCount: 0, count: 1100 } });
  const expanded = projectThreadDisplay(data, { ...request, display: { ...request.display,
    pricingGateGroup: { usageLineId: anchor.line.usageLineId, filter: "primary" },
  } }, { pricingSubAgents: smallAgents });
  expect(expanded.display!.pricingPage!.rows).toHaveLength(20);
  expect(expanded.display!.pricingPage!.rows.every((row) => row.nested && !row.orphan)).toBe(true);
});


it.each([false, true])("joins live gate metadata before pricing pagination (deferred=%s)", async (deferPricingGates) => {
  const data = snapshot(25);
  const parent = data.pricing!.lines[24]!;
  const gates = Array.from({ length: 30 }, (_, index) => ({
    ...line(100 + index), scope: "monitor" as const, source: "monitor" as const,
    usageLineId: `live-gate-${index}`, sourceItemId: `system:token-miser:live-${index}`,
  }));
  const agents: ThreadSubAgentSummary[] = gates.map((gate) => ({
    monitorId: gate.sourceItemId, parentTurnId: parent.turnId,
    task: "Evaluate fixture output", status: "success", createdAt: gate.createdAt, updatedAt: gate.createdAt,
    tokenMiserAccounting: {
      currency: "USD", originalModel: "gpt-5.5", baselineParentTokens: 1000, baselineParentCostMicros: 500_000,
      gateModel: "gpt-5.6-luna", gateTotalTokens: 110, gateCostMicros: 600,
      revealedParentTokens: 100, revealedParentCostMicros: 1000, savingsMicros: 498_400,
    },
  }));
  // The owner deliberately keeps these live helpers in memory, not the overlay.
  const overlayStore = {
    getThreadOverlayState: async () => undefined,
    getThreadSubAgents: async () => [],
    readThreadTokenMiserGateTotals: async () => emptyTokenMiserGateAccountingTotals(),
    readThreadPricing: async () => data.pricing,
    readThreadToolAccounting: async () => undefined,
  };
  const subAgentMonitorService = { liveCodexNativeSubAgentUsageRecords: new Map() };
  const registry: DesktopBackendRegistry = Object.assign(Object.create(DesktopBackendRegistry.prototype), {
    codexClient: { isDirectorWorker: () => false },
    threadArchiveCoordinator: archiveCoordinatorStandIn({ registry: () => registry, overlayStore }),
    overlayStore,
    assertNotBootstrap: () => {},
    resolveCodexLocalModelIdsFn: () => [],
    getActiveTurnForThread: () => ({ turnId: parent.turnId }),
    subAgentMonitorService,
    threadUsageLedger: usageLedgerStandIn({
      registry: () => registry,
      overlayStore,
      subAgentMonitorService,
      usageLines: new Map([["fixture", new Map(gates.map((gate) => [gate.usageLineId, gate]))]]),
      subAgents: new Map([["fixture", new Map(agents.map((agent) => [agent.monitorId, agent]))]]),
    }),
  });
  const display = { resource: "pricing" as const, limit: 20, deferPricingGates };
  const first = await registry.readThread({ threadId: "fixture", display });
  expect(first.display!.pricingPage!.totalRows).toBe(25);
  expect(first.display!.pricingPage!.rows).toHaveLength(20);
  expect(first.display!.pricingPage!.rows[0]).toMatchObject({
    orphan: false, line: { usageLineId: parent.usageLineId },
    gateSummary: { gateCount: 30, unpricedCount: 0 },
  });
  // The savings total counts the live gates the stored totals have not seen.
  expect(first.display!.pricing.tokenMiserSummary).toMatchObject({ decisionCount: 30, pricedDecisionCount: 30 });
  const second = await registry.readThread({ threadId: "fixture", display: { ...display, cursor: first.display!.nextCursor } });
  expect(second.display!.pricingPage!.rows).toHaveLength(5);
  expect(second.display!.nextCursor).toBeUndefined();
});

it("swaps a live gate's accounting for its stored version in the savings total", async () => {
  const accounting = (savingsMicros: number) => ({
    currency: "USD" as const, originalModel: "gpt-5.5", baselineParentTokens: 1000, baselineParentCostMicros: 500_000,
    gateModel: "gpt-5.6-luna", gateTotalTokens: 110, gateCostMicros: 600,
    revealedParentTokens: 100, revealedParentCostMicros: 1000, savingsMicros,
  });
  const gate = (name: string, savingsMicros: number): ThreadSubAgentSummary => ({
    monitorId: `system:token-miser:${name}`, task: "Gate", status: "success",
    createdAt: 1, updatedAt: 1, tokenMiserAccounting: accounting(savingsMicros),
  });
  // Stored: two gates. Live: a newer version of one of them and a new gate.
  const stored = [gate("kept", 1_000), gate("updated", 2_000)];
  const live = [gate("updated", 7_000), gate("new", 30_000)];
  const overlayStore = {
    getThreadOverlayState: async () => undefined,
    getThreadSubAgents: async (params: { monitorIds: readonly string[] }) =>
      stored.filter((card) => params.monitorIds.includes(card.monitorId)),
    readThreadTokenMiserGateTotals: async () =>
      totalTokenMiserGateAccountings(stored.map((card) => card.tokenMiserAccounting)),
    readThreadPricing: async () => ({ lines: [], summaries: [] }),
    readThreadToolAccounting: async () => undefined,
  };
  const subAgentMonitorService = { liveCodexNativeSubAgentUsageRecords: new Map() };
  const registry: DesktopBackendRegistry = Object.assign(Object.create(DesktopBackendRegistry.prototype), {
    codexClient: { isDirectorWorker: () => false },
    threadArchiveCoordinator: archiveCoordinatorStandIn({ registry: () => registry, overlayStore }),
    overlayStore,
    assertNotBootstrap: () => {},
    resolveCodexLocalModelIdsFn: () => [],
    getActiveTurnForThread: () => undefined,
    subAgentMonitorService,
    threadUsageLedger: usageLedgerStandIn({
      registry: () => registry,
      overlayStore,
      subAgentMonitorService,
      usageLines: new Map(),
      subAgents: new Map([["fixture", new Map(live.map((card) => [card.monitorId, card]))]]),
    }),
    // An empty ledger asks Codex for a pricing snapshot; there is none here.
    withCodexThreadClient: async () => undefined,
  });
  const result = await registry.readThread({ threadId: "fixture", display: { resource: "pricing" } });
  expect(result.display!.pricing.tokenMiserSummary).toMatchObject({
    decisionCount: 3, pricedDecisionCount: 3, terms: { savingsMicros: 1_000 + 7_000 + 30_000 },
  });
});

it("excludes hidden orphan gates before paging without removing their charges", () => {
  const data = snapshot(25);
  data.pricing!.lines.push(...Array.from({ length: 30 }, (_, index) => ({
    ...line(100 + index), scope: "monitor" as const, source: "monitor" as const,
    usageLineId: `orphan-${index}`, sourceItemId: `system:token-miser:orphan-${index}`,
  })));
  const first = projectThreadDisplay(data, { threadId: "fixture", display: { resource: "pricing", limit: 20 } });
  expect(first.display!.pricingPage!.totalRows).toBe(25);
  expect(first.display!.pricingPage!.rows).toHaveLength(20);
  expect(first.display!.pricingPage!.rows.every((row) => !row.orphan)).toBe(true);
  expect(first.display!.pricingPage!.summary).toMatchObject({ usageLineCount: 55, totalCostMicros: 33_000 });
  expect(first.display!.pricingPage!.totals.totalCreditMicros).toBeGreaterThan(0);
});

it("retains producer-proven navigation no-ops through subagent display projection", () => {
  expect(projectThreadDisplayEvent({ backend: "codex", notification: { method: "thread/subAgents/updated",
    params: { threadId: "parent", navigationChanged: false, subAgents: [] },
  } }).notification.params).toEqual({ threadId: "parent", navigationChanged: false });
});

it("defers completed ACP/Antigravity activity details while keeping inline cards, edits, and live rows intact", () => {
  const sizes: number[] = [];
  for (const repeatCount of [200, 800, 3_200]) {
    const data = snapshot(0);
    data.backend = "acp:antigravity";
    const bigOutput = "command output line\n".repeat(repeatCount);
    data.replay.entries = [{
      type: "activity",
      id: "call_15855702195294638312",
      summary: "Run tests",
      status: "completed",
      turn: { id: "pending:ag:1", status: "in_progress" },
      details: [{
        id: "call_15855702195294638312",
        kind: "command",
        label: "Run tests",
        command: { displayCommand: "pnpm test", rawCommand: "pnpm test", output: bigOutput },
      }],
    }];
    data.replay.messages = [];
    const projected = projectThreadDisplay(data, {
      backend: "acp:antigravity",
      threadId: "fixture",
      display: { resource: "transcript", deferActivityDetails: true },
    });
    const entry = projected.replay.entries[0]!;
    expect(entry).toMatchObject({
      type: "activity",
      id: "call_15855702195294638312",
      detailsRef: {
        backend: "acp:antigravity",
        threadId: "fixture",
        turnId: "pending:ag:1",
        entryId: "call_15855702195294638312",
      },
      details: [{ command: { output: undefined, rawCommand: undefined, displayCommand: "" } }],
    });
    sizes.push(Buffer.byteLength(JSON.stringify(projected), "utf8"));
  }
  // Deferred page size stays O(1) even as underlying command output grows 16x.
  expect(sizes[2]).toBe(sizes[0]);
  expect(sizes[0]!).toBeLessThan(2_048);

  const big = "x".repeat(4_096);
  const data = snapshot(0);
  data.backend = "acp:antigravity";
  const request = {
    backend: "acp:antigravity" as const,
    threadId: "fixture",
    display: { resource: "transcript" as const, deferActivityDetails: true },
  };
  const inlineCases = [
    { type: "activity" as const, id: "call_live", summary: "Running", status: "in_progress" as const, turn: { id: "t1", status: "in_progress" as const }, details: [{ id: "call_live", kind: "command" as const, label: "Running", command: { displayCommand: "ls", output: big } }] },
    { type: "activity" as const, id: "call_active_no_status", summary: "Streaming", turn: { id: "t1", status: "in_progress" as const }, details: [{ id: "call_active_no_status", kind: "command" as const, label: "Streaming", command: { displayCommand: "ls", output: big } }] },
    { type: "activity" as const, id: "call_warn", summary: "Warning", tone: "warning" as const, status: "completed" as const, turn: { id: "t1", status: "completed" as const }, details: [{ id: "call_warn", kind: "read" as const, label: "Warning", markdown: big }] },
    { type: "activity" as const, id: "acp-notice:1", summary: "Notice", status: "completed" as const, turn: { id: "t1", status: "completed" as const }, details: [{ id: "acp-notice:1", kind: "read" as const, label: "Notice", markdown: big }] },
    { type: "activity" as const, id: "correspondence:1", summary: "Sent message", status: "completed" as const, turn: { id: "t1", status: "completed" as const }, details: [{ id: "c1", kind: "read" as const, label: "Sent message", markdown: big }] },
    { type: "activity" as const, id: "call_edit", summary: "Edited a.ts", status: "completed" as const, turn: { id: "t1", status: "completed" as const }, details: [{ id: "call_edit", kind: "write" as const, label: "Edited a.ts", path: "/repo/a.ts", markdown: big, fileDiff: { kind: "update" as const, diff: "+1", additions: 1, removals: 0 } }] },
    { type: "activity" as const, id: "call_pr_watch", summary: "watch_thread_pull_request", status: "completed" as const, turn: { id: "t1", status: "completed" as const }, details: [{ id: "call_pr_watch", kind: "command" as const, label: "watch_thread_pull_request", command: { displayCommand: "watch_thread_pull_request", rawCommand: "mcp__pwragent__watch_thread_pull_request", source: "tool" as const, output: big } }] },
    { type: "activity" as const, id: "call_read_thread", summary: "read_thread", status: "completed" as const, turn: { id: "t1", status: "completed" as const }, details: [{ id: "call_read_thread", kind: "command" as const, label: "read_thread", command: { displayCommand: "read_thread", rawCommand: "mcp__pwragent__read_thread", source: "tool" as const, output: big } }] },
  ];
  for (const entry of inlineCases) {
    data.replay.entries = [entry];
    data.replay.messages = [];
    const projected = projectThreadDisplay(data, request).replay.entries[0]!;
    expect(projected).not.toHaveProperty("detailsRef");
  }
});

it("keeps ACP activities inline when any detail is still in_progress or rawCommand has trailing whitespace on an inline card", () => {
  const bigOutput = "output line\n".repeat(300);
  const request = {
    backend: "acp:antigravity" as const,
    threadId: "ag-thread",
    display: { resource: "transcript" as const, deferActivityDetails: true },
  };
  // Pinned MBT counterexample (seed 1015032540): completed entry shell containing an in_progress detail.
  const partialActivity = {
    type: "activity" as const,
    id: "call_partial_live",
    summary: "Run command",
    status: "completed" as const,
    turn: { id: "turn-1", status: "in_progress" as const },
    details: [{
      id: "call_partial_live:d",
      kind: "command" as const,
      label: "Run command",
      status: "in_progress" as const,
      command: { displayCommand: "pnpm test", rawCommand: "pnpm test", output: bigOutput },
    }],
  };
  const inlineCardWithWhitespace = {
    type: "activity" as const,
    id: "call_read_thread",
    summary: "Read thread",
    status: "completed" as const,
    turn: { id: "turn-1", status: "completed" as const },
    details: [{
      id: "call_read_thread:d",
      kind: "read" as const,
      label: "Read thread",
      status: "completed" as const,
      command: {
        source: "tool" as const,
        displayCommand: "read_thread",
        rawCommand: "mcp__pwragent__read_thread ",
        output: bigOutput,
      },
    }],
  };
  const data = snapshot(0);
  data.backend = "acp:antigravity";
  data.replay.entries = [partialActivity, inlineCardWithWhitespace];
  data.replay.messages = [];
  const projected = projectThreadDisplay(data, request).replay.entries;
  expect(projected[0]).not.toHaveProperty("detailsRef");
  expect(projected[1]).not.toHaveProperty("detailsRef");
});
