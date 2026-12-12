import "@testing-library/jest-dom/vitest";
import { act, renderHook } from "@testing-library/react";
import fc from "fast-check";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerReadThreadResponse,
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
  AppServerThreadReasoningEntry,
  AppServerThreadReviewEntry,
  AppServerThreadTurnMetadata,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadPricingDisplay } from "@pwragent/shared/thread-pricing-display";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopApi } from "../desktop-api";
import { useThreadSessionState } from "../useThreadSessionState";

// Multi-turn paginated owner model (local and federated remote viewer).
//
// Broken promise under test:
// Across live streaming (reasoning, in-progress reasoning/tools, reviews,
// messages), background tab switches, disconnects/reconnects, prefix
// retirement, clock skew, and paginated history reads, visible turns must
// appear in strictly nondecreasing owner turn order. An earlier turn's
// reasoning, tool, review, message, or usage rows must never resurface below
// a later turn or leak onto a newer page that skipped that turn.

type SimulatedTurn = {
  id: string;
  index: number;
  startedAt: number;
  completedAt?: number;
};

type ItemKind =
  | "reasoning"
  | "reasoningSingleFrame"
  | "reasoningInProgress"
  | "tool"
  | "toolInProgress"
  | "message"
  | "review";

type Command =
  | { kind: "startTurn" }
  | { kind: "item"; itemKind: ItemKind }
  | { kind: "completeTurn"; withOutput: boolean }
  | { kind: "switchAway" }
  | { kind: "switchBack" }
  | { kind: "disconnect" }
  | { kind: "reconnect" }
  | { kind: "reload" }
  | { kind: "loadOlder" }
  | { kind: "startInFlightRead" }
  | { kind: "resolveInFlightRead" };

type Scenario = {
  remote: boolean;
  pageSizeTurns: number;
  viewerClockSkewMs: number;
  commands: Command[];
};

const REMOTE_TARGET = { scope: "remote" as const, instanceId: "owner-m2" };

function buildThread(updatedAt: number, remote: boolean, id = "thread-1"): NavigationThreadSummary {
  return {
    id,
    title: "Paginated turn order thread",
    titleSource: "explicit",
    summary: "",
    source: "claude",
    linkedDirectories: [],
    inbox: { inInbox: false },
    updatedAt,
    ...(remote
      ? {
          federation: {
            ref: { target: REMOTE_TARGET, backend: "claude", threadId: id },
            instanceLabel: "Remote owner",
            capabilities: ["thread_detail", "event_subscriptions", "thread_display_bulk_reads"],
          },
        }
      : {}),
  };
}

class PaginatedOwnerModel {
  readonly turns: SimulatedTurn[] = [];
  readonly turnIndexById = new Map<string, number>();
  private readonly entriesByTurn = new Map<string, AppServerThreadEntry[]>();
  private nextTurnNumber = 0;
  private nextItemNumber = 0;
  ownerNow = 1_796_400_000_000;
  viewerClockSkewMs: number;
  displayRevision = 0;
  disconnected = false;
  emit: (event: AgentEvent) => void = () => undefined;

  constructor(
    readonly remote: boolean,
    readonly pageSizeTurns: number,
    viewerClockSkewMs = 0,
  ) {
    this.viewerClockSkewMs = viewerClockSkewMs;
  }

  viewerNow(): number {
    return this.ownerNow + this.viewerClockSkewMs;
  }

  activeTurn(): SimulatedTurn | undefined {
    const last = this.turns.at(-1);
    return last && last.completedAt === undefined ? last : undefined;
  }

  private send(method: string, params: Record<string, unknown>, bypassDisconnect = false): void {
    if (this.disconnected && !bypassDisconnect) {
      return;
    }
    this.emit({
      backend: "claude",
      ...(this.remote ? { federationTarget: REMOTE_TARGET } : {}),
      notification: { method, params },
    } as AgentEvent);
  }

  private turnMeta(turn: SimulatedTurn): AppServerThreadTurnMetadata {
    return turn.completedAt === undefined
      ? { id: turn.id, status: "in_progress", startedAt: turn.startedAt }
      : { id: turn.id, status: "completed", startedAt: turn.startedAt, completedAt: turn.completedAt };
  }

  startTurn(): SimulatedTurn {
    const index = this.nextTurnNumber++;
    const id = `turn-${index}`;
    const turn: SimulatedTurn = { id, index, startedAt: this.ownerNow };
    this.turns.push(turn);
    this.turnIndexById.set(id, index);
    const prompt: AppServerThreadMessageEntry = {
      type: "message",
      id: `user:${id}`,
      role: "user",
      text: `Prompt ${index}`,
      createdAt: this.ownerNow,
      turn: { id },
    };
    this.entriesByTurn.set(id, [prompt]);
    this.displayRevision += 1;
    this.send("turn/started", {
      threadId: "thread-1",
      turn: { id, status: "in_progress", startedAt: turn.startedAt },
    });
    this.send("item/completed", {
      threadId: "thread-1",
      turnId: id,
      item: { id: prompt.id, type: "userMessage", text: prompt.text },
    });
    this.ownerNow += 1_000;
    return turn;
  }

  emitItem(itemKind: ItemKind): string | undefined {
    const turn = this.activeTurn();
    if (!turn) return undefined;
    const seq = this.nextItemNumber++;
    const list = this.entriesByTurn.get(turn.id)!;
    this.ownerNow += 1_000;
    const startedAt = this.ownerNow;

    if (
      itemKind === "reasoning"
      || itemKind === "reasoningSingleFrame"
      || itemKind === "reasoningInProgress"
    ) {
      const id = `reasoning:msg_${turn.index}_${seq}:0`;
      const text = `Thought ${turn.index}.${seq}`;
      if (itemKind !== "reasoningSingleFrame") {
        this.send("item/started", {
          threadId: "thread-1",
          turnId: turn.id,
          item: { id, type: "reasoning", summary: [], content: [] },
        });
        this.ownerNow += 1_000;
        this.send("item/reasoning/textDelta", {
          threadId: "thread-1",
          turnId: turn.id,
          itemId: id,
          contentIndex: 0,
          delta: text,
        });
      }
      const entry: AppServerThreadReasoningEntry = {
        type: "reasoning",
        id,
        createdAt: startedAt,
        completedAt: itemKind === "reasoningInProgress" ? undefined : this.ownerNow,
        durationMs: itemKind === "reasoningInProgress" ? undefined : this.ownerNow - startedAt,
        status: itemKind === "reasoningInProgress" ? "in_progress" : "completed",
        summary: [],
        content: [text],
        turn: { id: turn.id },
      };
      list.push(entry);
      if (itemKind !== "reasoningInProgress") {
        this.send("item/completed", {
          threadId: "thread-1",
          turnId: turn.id,
          item: {
            id,
            type: "reasoning",
            summary: [],
            content: [text],
            durationMs: entry.durationMs,
          },
        });
      }
      return id;
    }

    if (itemKind === "tool" || itemKind === "toolInProgress") {
      const id = `tool_${turn.index}_${seq}`;
      const command = `echo ${id}`;
      this.send("item/started", {
        threadId: "thread-1",
        turnId: turn.id,
        item: { id, status: "in_progress", type: "commandExecution", command },
      });
      this.ownerNow += 500;
      const entry: AppServerThreadActivityEntry = {
        type: "activity",
        id,
        summary: "Ran 1 command",
        status: itemKind === "toolInProgress" ? "in_progress" : "completed",
        createdAt: startedAt,
        details: [{
          id,
          kind: "command",
          label: command,
          status: itemKind === "toolInProgress" ? "in_progress" : "completed",
        }],
        turn: { id: turn.id },
      };
      list.push(entry);
      if (itemKind !== "toolInProgress") {
        this.send("item/completed", {
          threadId: "thread-1",
          turnId: turn.id,
          item: { id, status: "completed", type: "commandExecution", command, aggregatedOutput: "ok" },
        });
      }
      return id;
    }

    if (itemKind === "review") {
      const id = `review_${turn.index}_${seq}`;
      const entry: AppServerThreadReviewEntry = {
        type: "review",
        id,
        createdAt: startedAt,
        review: `Review findings ${turn.index}.${seq}`,
        turn: { id: turn.id },
      };
      list.push(entry);
      this.send("item/completed", {
        threadId: "thread-1",
        turnId: turn.id,
        item: { id, type: "exitedReviewMode", review: entry.review },
      });
      return id;
    }

    const id = `msg_${turn.index}_${seq}`;
    const text = `Reply ${turn.index}.${seq}`;
    const entry: AppServerThreadMessageEntry = {
      type: "message",
      id,
      role: "assistant",
      text,
      turn: { id: turn.id },
    };
    list.push(entry);
    this.send("item/agentMessage/delta", {
      threadId: "thread-1",
      turnId: turn.id,
      itemId: id,
      delta: text,
    });
    this.send("item/completed", {
      threadId: "thread-1",
      turnId: turn.id,
      item: { id, type: "agentMessage", text },
    });
    return id;
  }

  completeTurn(withOutput: boolean): SimulatedTurn | undefined {
    const turn = this.activeTurn();
    if (!turn) return undefined;
    const list = this.entriesByTurn.get(turn.id)!;
    // Settle any in-progress entries in the owner's stored turn record.
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i]!;
      if (entry.type === "reasoning" && entry.status === "in_progress") {
        list[i] = { ...entry, status: "completed", completedAt: this.ownerNow };
      } else if (entry.type === "activity" && entry.status === "in_progress") {
        list[i] = {
          ...entry,
          status: "completed",
          details: entry.details.map((detail) => ({ ...detail, status: "completed" })),
        };
      }
    }
    const answerText = `Final answer ${turn.index}`;
    const answerId = `msg_final_${turn.index}`;
    const answer: AppServerThreadMessageEntry = {
      type: "message",
      id: answerId,
      role: "assistant",
      phase: "final",
      text: answerText,
      turn: { id: turn.id },
    };
    list.push(answer);
    this.send("item/agentMessage/delta", {
      threadId: "thread-1",
      turnId: turn.id,
      itemId: answerId,
      delta: answerText,
    });
    this.send("item/completed", {
      threadId: "thread-1",
      turnId: turn.id,
      item: { id: answerId, type: "agentMessage", text: answerText, phase: "final" },
    });
    this.ownerNow += 1_000;
    turn.completedAt = this.ownerNow;
    this.displayRevision += 1;
    this.send("thread/tokenUsage/updated", {
      threadId: "thread-1",
      turnId: turn.id,
      model: "claude-opus-5-5",
      tokenUsage: {
        last: {
          inputTokens: 1_000 + turn.index,
          cachedInputTokens: 900,
          cacheWriteInputTokens: 10,
          outputTokens: 50,
          reasoningOutputTokens: 5,
          totalTokens: 1_050 + turn.index,
        },
        claudeCostUSD: 1 + turn.index,
        model: "claude-opus-5-5",
      },
    });
    this.send("turn/completed", {
      threadId: "thread-1",
      turnId: turn.id,
      turn: {
        id: turn.id,
        status: "completed",
        startedAt: turn.startedAt,
        completedAt: turn.completedAt,
        output: withOutput ? [{ type: "output_text", text: answerText }] : [],
      },
    });
    this.ownerNow += 60_000;
    return turn;
  }

  emitReconnect(): void {
    this.disconnected = false;
    if (!this.remote) return;
    this.send("federation/eventStream/changed", {
      instanceId: REMOTE_TARGET.instanceId,
      epoch: `epoch-${this.displayRevision}-${this.ownerNow}`,
    }, true);
  }

  readAccounting(requestedTurns: AppServerThreadTurnMetadata[]): AppServerReadThreadResponse {
    const entries: AppServerThreadActivityEntry[] = [];
    for (const requested of requestedTurns) {
      const turn = this.turns.find((candidate) => candidate.id === requested.id);
      if (!turn?.completedAt) continue;
      entries.push({
        type: "activity",
        id: `live-turn-usage-${turn.id}`,
        summary: `Turn usage: turn-${turn.index}`,
        status: "completed",
        details: [],
        createdAt: turn.completedAt,
        turn: this.turnMeta(turn),
      });
    }
    return {
      backend: "claude",
      fetchedAt: this.ownerNow,
      threadId: "thread-1",
      threadStatus: this.activeTurn() ? "active" : "idle",
      display: {
        revision: `rev-${this.displayRevision}`,
        pricing: buildThreadPricingDisplay({}),
      },
      replay: {
        entries,
        messages: [],
        pagination: { supportsPagination: true, hasPreviousPage: false },
      },
    };
  }

  readPage(before?: string): AppServerReadThreadResponse {
    const endTurnExclusive = before
      ? this.turns.findIndex((turn) => `user:${turn.id}` === before)
      : this.turns.length;
    const boundedEnd = endTurnExclusive < 0 ? this.turns.length : endTurnExclusive;
    const startTurn = Math.max(0, boundedEnd - this.pageSizeTurns);
    const pageTurns = this.turns.slice(startTurn, boundedEnd);
    const entries: AppServerThreadEntry[] = [];
    for (const turn of pageTurns) {
      const meta = this.turnMeta(turn);
      for (const raw of this.entriesByTurn.get(turn.id) ?? []) {
        entries.push({ ...raw, turn: meta });
      }
    }
    const messages = entries
      .filter((entry): entry is AppServerThreadMessageEntry => entry.type === "message")
      .map(({ type: _type, ...message }) => message);
    const firstTurnOnPage = pageTurns[0];
    const hasPreviousPage = startTurn > 0 && firstTurnOnPage !== undefined;
    return {
      backend: "claude",
      fetchedAt: this.ownerNow,
      threadId: "thread-1",
      threadStatus: this.activeTurn() ? "active" : "idle",
      display: {
        revision: `rev-${this.displayRevision}`,
        pricing: buildThreadPricingDisplay({}),
      },
      replay: {
        entries,
        messages,
        pagination: hasPreviousPage
          ? { supportsPagination: true, hasPreviousPage: true, previousCursor: `user:${firstTurnOnPage.id}` }
          : { supportsPagination: true, hasPreviousPage: false },
      },
    };
  }
}

function assertTranscriptInvariants(
  label: string,
  entries: AppServerThreadEntry[],
  owner: PaginatedOwnerModel,
  mustContainIds: ReadonlySet<string> = new Set(),
): void {
  // 1. No duplicate entry IDs.
  const seenIds = new Set<string>();
  const seenContentIds = new Set<string>();
  for (const entry of entries) {
    expect(seenIds.has(entry.id), `${label}: duplicate entry id ${entry.id}`).toBe(false);
    seenIds.add(entry.id);
    seenContentIds.add(entry.id);
    if (entry.type === "activity") {
      for (const detail of entry.details) {
        seenContentIds.add(detail.id);
      }
    }
  }

  // 2. Turn order must be strictly nondecreasing by owner turn index.
  let highestTurnIndex = -1;
  const renderedSummary = entries.map((entry) => `${entry.turn?.id ?? "?"}:${entry.type}:${entry.id}`);
  for (const entry of entries) {
    const turnId = entry.turn?.id;
    if (!turnId) continue;
    const turnIndex = owner.turnIndexById.get(turnId);
    if (turnIndex === undefined) continue;
    expect(
      turnIndex >= highestTurnIndex,
      `${label}: earlier turn ${turnId} (index ${turnIndex}) appeared after turn index ${highestTurnIndex}\n${renderedSummary.join("\n")}`,
    ).toBe(true);
    highestTurnIndex = Math.max(highestTurnIndex, turnIndex);
  }

  // 3. Every live item seen after an in-flight read capture stays visible.
  for (const id of mustContainIds) {
    expect(
      seenContentIds.has(id),
      `${label}: missing post-capture live item ${id}\n${renderedSummary.join("\n")}`,
    ).toBe(true);
  }
}

async function replayScenario(
  scenario: Scenario,
  onFinal?: (
    entries: AppServerThreadEntry[],
    owner: PaginatedOwnerModel,
    session: ReturnType<typeof useThreadSessionState>,
  ) => void,
): Promise<void> {
  const owner = new PaginatedOwnerModel(
    scenario.remote,
    scenario.pageSizeTurns,
    scenario.viewerClockSkewMs,
  );
  vi.useFakeTimers();
  vi.spyOn(Date, "now").mockImplementation(() => owner.viewerNow());

  let holdNextTranscriptRead = false;
  let transcriptReadSeq = 0;
  const deferredReads: Array<{
    snapshot: AppServerReadThreadResponse;
    resolve: (response: AppServerReadThreadResponse) => void;
    liveItemsAfterCapture: Set<string>;
    readSeq: number;
  }> = [];

  const readThread = vi.fn<NonNullable<DesktopApi["readThread"]>>(async (request) => {
    if (request.threadId !== "thread-1") {
      return {
        backend: "claude",
        fetchedAt: owner.ownerNow,
        threadId: request.threadId,
        threadStatus: "idle",
        replay: {
          entries: [],
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      };
    }
    if (request.display?.resource === "accounting") {
      return owner.readAccounting(request.display.turns ?? []);
    }
    const snapshot = owner.readPage(request.before);
    let readSeq = transcriptReadSeq;
    if (!request.before) {
      readSeq = ++transcriptReadSeq;
    }
    if (holdNextTranscriptRead && !request.before) {
      holdNextTranscriptRead = false;
      return await new Promise<AppServerReadThreadResponse>((resolve) => {
        deferredReads.push({
          snapshot,
          resolve,
          liveItemsAfterCapture: new Set(),
          readSeq,
        });
      });
    }
    return snapshot;
  });

  const listeners = new Set<(event: AgentEvent) => void>();
  owner.emit = (event) => {
    for (const listener of listeners) {
      listener(event);
    }
  };
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    readThread,
  };

  let updatedAt = 1_000;
  let selectedId = "thread-1";
  const { result, rerender, unmount } = renderHook(
    ({ thread }) => useThreadSessionState({ desktopApi, thread }),
    { initialProps: { thread: buildThread(updatedAt, scenario.remote, selectedId) } },
  );

  const settle = async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
  };

  try {
    await settle();
    for (const [stepIndex, cmd] of scenario.commands.entries()) {
      if (cmd.kind === "startTurn") {
        if (owner.activeTurn()) continue;
        act(() => {
          owner.startTurn();
        });
        await settle();
      } else if (cmd.kind === "item") {
        if (!owner.activeTurn()) continue;
        let emittedId: string | undefined;
        act(() => {
          emittedId = owner.emitItem(cmd.itemKind);
        });
        if (emittedId && selectedId === "thread-1" && !owner.disconnected) {
          for (const deferred of deferredReads) {
            deferred.liveItemsAfterCapture.add(emittedId);
          }
        }
        await settle();
      } else if (cmd.kind === "completeTurn") {
        if (!owner.activeTurn()) continue;
        act(() => {
          owner.completeTurn(cmd.withOutput);
        });
        await settle();
      } else if (cmd.kind === "switchAway") {
        if (selectedId === "thread-2") continue;
        selectedId = "thread-2";
        updatedAt += 1_000;
        rerender({ thread: buildThread(updatedAt, scenario.remote, selectedId) });
        await settle();
      } else if (cmd.kind === "switchBack") {
        if (selectedId === "thread-1") continue;
        selectedId = "thread-1";
        updatedAt += 1_000;
        rerender({ thread: buildThread(updatedAt, scenario.remote, selectedId) });
        await settle();
      } else if (cmd.kind === "disconnect") {
        owner.disconnected = true;
      } else if (cmd.kind === "reconnect") {
        owner.disconnected = false;
        if (!scenario.remote) {
          if (selectedId === "thread-1") {
            await act(async () => {
              await result.current.reload();
            });
            await settle();
          }
        } else {
          act(() => {
            owner.emitReconnect();
          });
          await settle();
        }
      } else if (cmd.kind === "reload") {
        if (selectedId !== "thread-1") continue;
        await act(async () => {
          await result.current.reload();
        });
        await settle();
      } else if (cmd.kind === "loadOlder") {
        if (selectedId !== "thread-1") continue;
        await act(async () => {
          await result.current.loadOlder();
        });
        await settle();
      } else if (cmd.kind === "startInFlightRead") {
        if (selectedId !== "thread-1" || deferredReads.length > 0) continue;
        holdNextTranscriptRead = true;
        act(() => {
          void result.current.reload();
        });
        await act(async () => {
          await Promise.resolve();
        });
      } else if (cmd.kind === "resolveInFlightRead") {
        const deferred = deferredReads.shift();
        if (!deferred) continue;
        await act(async () => {
          deferred.resolve(deferred.snapshot);
          await Promise.resolve();
        });
        await settle();
        if (selectedId === "thread-1") {
          assertTranscriptInvariants(
            `step ${stepIndex} resolveInFlightRead`,
            result.current.entries,
            owner,
            deferred.readSeq === transcriptReadSeq && deferredReads.length === 0
              ? deferred.liveItemsAfterCapture
              : new Set(),
          );
        }
        continue;
      }

      if (selectedId === "thread-1") {
        assertTranscriptInvariants(`step ${stepIndex} ${cmd.kind}`, result.current.entries, owner);
      }
    }

    while (deferredReads.length > 0) {
      const deferred = deferredReads.shift()!;
      await act(async () => {
        deferred.resolve(deferred.snapshot);
        await Promise.resolve();
      });
    }
    if (selectedId !== "thread-1") {
      selectedId = "thread-1";
      updatedAt += 1_000;
      rerender({ thread: buildThread(updatedAt, scenario.remote, selectedId) });
    }
    await settle();
    assertTranscriptInvariants("final", result.current.entries, owner);
    onFinal?.(result.current.entries, owner, result.current);
  } finally {
    unmount();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
}

const commandArbitrary: fc.Arbitrary<Command> = fc.oneof(
  { weight: 3, arbitrary: fc.constant({ kind: "startTurn" as const }) },
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("item" as const),
      itemKind: fc.constantFrom<ItemKind>(
        "reasoning",
        "reasoningSingleFrame",
        "reasoningInProgress",
        "tool",
        "toolInProgress",
        "message",
        "review",
      ),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("completeTurn" as const),
      withOutput: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.constant({ kind: "switchAway" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "switchBack" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "disconnect" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "reconnect" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "reload" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "loadOlder" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "startInFlightRead" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "resolveInFlightRead" as const }) },
);

const scenarioArbitrary: fc.Arbitrary<Scenario> = fc.record({
  remote: fc.boolean(),
  pageSizeTurns: fc.constantFrom(1, 2),
  viewerClockSkewMs: fc.constantFrom(-5_000, 0, 5_000),
  commands: fc.array(commandArbitrary, { minLength: 10, maxLength: 32, size: "max" }),
});

describe("paginated multi-turn transcript order", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // Pinned reproduction of the reported bug: remote viewer observes turn 0's
  // reasoning live, turn 0 finishes with output text (no immediate reread),
  // the viewer misses later turns while disconnected, and reconnects to a
  // paginated read returning only turn 1. Turn 0's unpruned reasoning and
  // owner-fetched Turn usage must not appear below turn 1.
  it("drops an earlier completed turn's live reasoning and usage when a paginated read advances past it", async () => {
    await replayScenario(
      {
        remote: true,
        pageSizeTurns: 1,
        viewerClockSkewMs: 0,
        commands: [
          { kind: "startTurn" },
          { kind: "item", itemKind: "reasoning" },
          { kind: "item", itemKind: "reasoningSingleFrame" },
          { kind: "item", itemKind: "tool" },
          { kind: "completeTurn", withOutput: true },
          { kind: "disconnect" },
          { kind: "startTurn" },
          { kind: "item", itemKind: "message" },
          { kind: "completeTurn", withOutput: true },
          { kind: "reconnect" },
        ],
      },
      (entries) => {
        expect(entries.map((entry) => entry.turn?.id)).not.toContain("turn-0");
      },
    );
  });

  // Pinned reproduction of prefix retirement in a continuously mounted warm
  // observer: once > 2 * WARM_TAIL_ROWS (160) rows accumulate, retiring early
  // turns into loadedHistory must carry their live reasoning into history and
  // remove them from optimisticEntries so they never jump below the latest turn.
  it("keeps turn order monotonic and preserves retired reasoning when warm-observer prefix retirement runs", async () => {
    const commands: Command[] = [
      { kind: "startTurn" },
      { kind: "item", itemKind: "reasoning" },
      { kind: "item", itemKind: "tool" },
      { kind: "completeTurn", withOutput: true },
    ];
    for (let i = 0; i < 85; i += 1) {
      commands.push(
        { kind: "startTurn" },
        { kind: "completeTurn", withOutput: true },
      );
    }
    await replayScenario(
      {
        remote: true,
        pageSizeTurns: 2,
        viewerClockSkewMs: 0,
        commands,
      },
      (entries) => {
        const turn0Ids = entries
          .filter((entry) => entry.turn?.id === "turn-0")
          .map((entry) => entry.id);
        expect(turn0Ids).toContain("reasoning:msg_0_0:0");
      },
    );
  });

  // Shrunk counterexample (seed -580924303): a local review + reasoning turn
  // finishes while switched away, then a later turn completes on a 1-turn
  // paginated page. When the paginated refresh skips turn 0 behind its cursor,
  // turn 0's pre-capture reasoning and review are both pruned.
  it("drops earlier-turn reasoning and skipped-turn reviews when a paginated read advances past turn 0", async () => {
    await replayScenario(
      {
        remote: false,
        pageSizeTurns: 1,
        viewerClockSkewMs: -5_000,
        commands: [
          { kind: "startTurn" },
          { kind: "switchAway" },
          { kind: "item", itemKind: "review" },
          { kind: "item", itemKind: "reasoning" },
          { kind: "completeTurn", withOutput: false },
          { kind: "startTurn" },
          { kind: "switchBack" },
          { kind: "completeTurn", withOutput: false },
        ],
      },
      (entries) => {
        expect(entries.some((entry) => entry.type === "reasoning" && entry.turn?.id === "turn-0")).toBe(false);
        const lastTurn0Index = entries.findLastIndex((entry) => entry.turn?.id === "turn-0");
        const firstTurn1Index = entries.findIndex((entry) => entry.turn?.id === "turn-1");
        expect(firstTurn1Index).toBeGreaterThanOrEqual(0);
        if (lastTurn0Index !== -1) {
          expect(lastTurn0Index).toBeLessThan(firstTurn1Index);
        }
      },
    );
  });

  // Review finding 2: a skipped earlier turn's review card must be pruned when
  // a paginated refresh jumps ahead to turn 2, so it neither leaks onto the
  // turn 2 page nor resurfaces below turn 1 when loadOlder fetches turn 1.
  it("prunes skipped-turn optimistic reviews so loadOlder never places turn 0 below turn 1", async () => {
    await replayScenario(
      {
        remote: true,
        pageSizeTurns: 1,
        viewerClockSkewMs: 0,
        commands: [
          { kind: "startTurn" },
          { kind: "item", itemKind: "review" },
          { kind: "disconnect" },
          { kind: "completeTurn", withOutput: true },
          { kind: "startTurn" },
          { kind: "completeTurn", withOutput: true },
          { kind: "startTurn" },
          { kind: "completeTurn", withOutput: true },
          { kind: "reconnect" },
          { kind: "loadOlder" },
        ],
      },
      (entries) => {
        expect(entries.map((entry) => entry.turn?.id)).not.toContain("turn-0");
        expect(entries.map((entry) => entry.turn?.id)).toContain("turn-1");
        expect(entries.map((entry) => entry.turn?.id)).toContain("turn-2");
      },
    );
  });

  // Mid-turn disconnect with positive viewer clock skew: the viewer saw
  // in-progress reasoning and tool rows on turn 0, missed turn/completed while
  // disconnected, and reconnected to a paginated page holding only turn 1.
  it("drops stale in-progress rows from a skipped earlier turn even with positive viewer clock skew", async () => {
    await replayScenario(
      {
        remote: true,
        pageSizeTurns: 1,
        viewerClockSkewMs: 5_000,
        commands: [
          { kind: "startTurn" },
          { kind: "item", itemKind: "reasoningInProgress" },
          { kind: "item", itemKind: "toolInProgress" },
          { kind: "disconnect" },
          { kind: "completeTurn", withOutput: true },
          { kind: "startTurn" },
          { kind: "completeTurn", withOutput: true },
          { kind: "reconnect" },
        ],
      },
      (entries) => {
        expect(entries.map((entry) => entry.turn?.id)).not.toContain("turn-0");
      },
    );
  });

  // Shrunk counterexample (seed -93314664, path 4:0:0:2:1:1:1:1:1:1:1:1:1:1:1):
  // a local viewer whose clock runs 5s behind the owner sees turn 0's
  // reasoning live, then misses turn 0's completion and turn 1's start. The
  // reload returns a one-turn page holding only the active turn 1. The viewer
  // still believes turn 0 is running, but the owner's page has moved past it,
  // so turn 0's retained reasoning (and the usage row fetched for it) must not
  // render below turn 1's prompt.
  it("drops a skipped turn's live reasoning when the viewer still believes that turn is active", async () => {
    await replayScenario(
      {
        remote: false,
        pageSizeTurns: 1,
        viewerClockSkewMs: -5_000,
        commands: [
          { kind: "startTurn" },
          { kind: "item", itemKind: "reasoning" },
          { kind: "disconnect" },
          { kind: "completeTurn", withOutput: false },
          { kind: "startTurn" },
          { kind: "reload" },
        ],
      },
      (entries) => {
        expect(entries.map((entry) => entry.turn?.id)).not.toContain("turn-0");
        expect(entries.map((entry) => entry.id)).toContain("user:turn-1");
      },
    );
  });

  // The same reload must hand the active turn to turn 1, so turn 1's
  // completion settles the thread instead of leaving the stale turn 0 active.
  it("settles the adopted turn when it completes after a reload skipped the stale active turn", async () => {
    await replayScenario(
      {
        remote: false,
        pageSizeTurns: 1,
        viewerClockSkewMs: -5_000,
        commands: [
          { kind: "startTurn" },
          { kind: "item", itemKind: "reasoning" },
          { kind: "disconnect" },
          { kind: "completeTurn", withOutput: false },
          { kind: "startTurn" },
          { kind: "reconnect" },
          { kind: "completeTurn", withOutput: false },
        ],
      },
      (entries, _owner, session) => {
        expect(entries.map((entry) => entry.turn?.id)).not.toContain("turn-0");
        expect(session.activeTurnId).toBeUndefined();
      },
    );
  });

  // A split review (or a steer) runs a child turn whose rootTurnId is the
  // active turn, and the live turn/started path keeps the root active. A
  // paginated reload that shows only the child turn, with the root behind the
  // cursor, must not hand the active turn to the child.
  it.each([
    { label: "page rows carry the root", entryRoot: true },
    { label: "only the live turn/started carried the root", entryRoot: false },
  ])("keeps the root turn active when a paginated reload shows only its child turn ($label)", async ({ entryRoot }) => {
    vi.useFakeTimers();
    let ownerNow = 1_796_400_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => ownerNow);
    let serveChildPage = false;
    const childTurn = {
      id: "turn-inner",
      status: "in_progress" as const,
      startedAt: ownerNow + 2_000,
      ...(entryRoot ? { rootTurnId: "turn-outer" } : {}),
    };
    const readThread = vi.fn<NonNullable<DesktopApi["readThread"]>>(async () => {
      const entries: AppServerThreadEntry[] = serveChildPage
        ? [{
            type: "message",
            id: "user:turn-inner",
            role: "user",
            text: "Review the branch",
            createdAt: childTurn.startedAt,
            turn: childTurn,
          }]
        : [];
      return {
        backend: "claude",
        fetchedAt: ownerNow,
        threadId: "thread-1",
        threadStatus: serveChildPage ? "active" : "idle",
        display: { revision: `rev-${serveChildPage ? 1 : 0}`, pricing: buildThreadPricingDisplay({}) },
        replay: {
          entries,
          messages: entries
            .filter((entry): entry is AppServerThreadMessageEntry => entry.type === "message")
            .map(({ type: _type, ...message }) => message),
          pagination: serveChildPage
            ? { supportsPagination: true, hasPreviousPage: true, previousCursor: "user:turn-inner" }
            : { supportsPagination: true, hasPreviousPage: false },
        },
      };
    });
    const listeners = new Set<(event: AgentEvent) => void>();
    const emit = (method: string, params: Record<string, unknown>) => {
      for (const listener of listeners) {
        listener({ backend: "claude", notification: { method, params } } as AgentEvent);
      }
    };
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      readThread,
    };

    const { result, unmount } = renderHook(
      () => useThreadSessionState({ desktopApi, thread: buildThread(1_000, false) }),
    );
    const settle = async () => {
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    };
    try {
      await settle();
      act(() => {
        emit("turn/started", {
          threadId: "thread-1",
          turn: { id: "turn-outer", status: "in_progress", startedAt: ownerNow },
        });
        emit("item/completed", {
          threadId: "thread-1",
          turnId: "turn-outer",
          item: { id: "user:turn-outer", type: "userMessage", text: "Start the review" },
        });
        ownerNow += 2_000;
        emit("turn/started", {
          threadId: "thread-1",
          turn: { id: "turn-inner", rootTurnId: "turn-outer", status: "in_progress", startedAt: ownerNow },
        });
      });
      await settle();
      expect(result.current.activeTurnId).toBe("turn-outer");

      serveChildPage = true;
      await act(async () => {
        await result.current.reload();
      });
      await settle();

      expect(result.current.activeTurnId).toBe("turn-outer");
    } finally {
      unmount();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  // Review finding 4 (in-flight read race): live reasoning and tool rows
  // observed after a paginated read was issued must survive even when a later
  // turn also finishes during the read (making latestResponseTurnId !== turn-2
  // and createdAt <= latestResponseCreatedAt under negative clock skew).
  it("keeps live reasoning and tool rows observed while a history read is in flight", async () => {
    await replayScenario(
      {
        remote: true,
        pageSizeTurns: 1,
        viewerClockSkewMs: -120_000,
        commands: [
          { kind: "startTurn" },
          { kind: "completeTurn", withOutput: true },
          { kind: "startTurn" },
          { kind: "completeTurn", withOutput: true },
          { kind: "startInFlightRead" },
          { kind: "startTurn" },
          { kind: "item", itemKind: "reasoning" },
          { kind: "item", itemKind: "tool" },
          { kind: "completeTurn", withOutput: true },
          { kind: "startTurn" },
          { kind: "completeTurn", withOutput: true },
          { kind: "resolveInFlightRead" },
        ],
      },
      (entries) => {
        const ids = entries.flatMap((entry) =>
          entry.type === "activity"
            ? [entry.id, ...entry.details.map((detail) => detail.id)]
            : [entry.id],
        );
        expect(ids).toContain("reasoning:msg_2_0:0");
        expect(ids).toContain("tool_2_1");
      },
    );
  });

  // Review finding 1: a lagging paginated read that ends at turn 1 while turn 2
  // is still active must not prune turn 2's pre-capture live rows, and entries
  // inserted via upsertLiveTranscriptEntry during an in-flight paginated read
  // must survive when that read resolves.
  it("keeps live rows of an active turn on a lagging paginated read and keeps in-flight upserted live entries", async () => {
    const owner = new PaginatedOwnerModel(true, 1, 0);
    vi.useFakeTimers();
    vi.spyOn(Date, "now").mockImplementation(() => owner.viewerNow());

    let returnLaggingSnapshot = false;
    let deferredRead: ((response: AppServerReadThreadResponse) => void) | undefined;
    const listeners = new Set<(event: AgentEvent) => void>();
    owner.emit = (event) => {
      for (const listener of listeners) listener(event);
    };
    const readThread = vi.fn<NonNullable<DesktopApi["readThread"]>>(async (request) => {
      if (request.display?.resource === "accounting") {
        return owner.readAccounting(request.display.turns ?? []);
      }
      if (returnLaggingSnapshot) {
        returnLaggingSnapshot = false;
        // Lagging paginated snapshot ending at turn-1 while turn-2 is active.
        const page = owner.readPage("user:turn-2");
        const lagging: AppServerReadThreadResponse = {
          ...page,
          threadStatus: "active",
        };
        return await new Promise<AppServerReadThreadResponse>((resolve) => {
          deferredRead = resolve;
        }).then(() => lagging);
      }
      return owner.readPage(request.before);
    });
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      readThread,
    };

    const { result, unmount } = renderHook(
      () => useThreadSessionState({ desktopApi, thread: buildThread(1_000, true) }),
    );
    const settle = async () => {
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    };
    try {
      await settle();
      act(() => {
        owner.startTurn();
        owner.completeTurn(true);
        owner.startTurn();
        owner.completeTurn(true);
        // Active turn-2 emits reasoning and tool BEFORE the lagging read starts.
        owner.startTurn();
        owner.emitItem("reasoning");
        owner.emitItem("tool");
      });
      await settle();

      returnLaggingSnapshot = true;
      act(() => { void result.current.reload(); });
      await act(async () => { await Promise.resolve(); });

      // While the paginated read is in flight, upsert a live entry for turn-2.
      act(() => {
        result.current.upsertLiveTranscriptEntry({
          type: "activity",
          id: "live-subagent-turn-2",
          summary: "Subagent active",
          status: "in_progress",
          createdAt: owner.viewerNow(),
          details: [{ id: "live-subagent-turn-2:detail", kind: "read", label: "Checking", status: "in_progress" }],
          turn: { id: "turn-2", status: "in_progress" },
        });
      });

      await act(async () => {
        deferredRead?.(owner.readPage());
        await Promise.resolve();
      });
      await settle();

      const ids = result.current.entries.flatMap((entry) =>
        entry.type === "activity"
          ? [entry.id, ...entry.details.map((detail) => detail.id)]
          : [entry.id],
      );
      expect(ids).toContain("reasoning:msg_2_0:0");
      expect(ids).toContain("tool_2_1");
      expect(ids).toContain("live-subagent-turn-2");
    } finally {
      unmount();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  // Review finding 5: an earlier completed turn whose rows exist only in
  // optimisticEntries (no replay message row in settled) must still be retired
  // during warm-observer prefix retirement instead of jumping below later turns.
  it("retires earlier completed optimistic-only turns during warm-observer prefix retirement", async () => {
    const owner = new PaginatedOwnerModel(true, 2, 0);
    vi.useFakeTimers();
    vi.spyOn(Date, "now").mockImplementation(() => owner.viewerNow());

    const listeners = new Set<(event: AgentEvent) => void>();
    owner.emit = (event) => {
      for (const listener of listeners) listener(event);
    };
    const readThread = vi.fn<NonNullable<DesktopApi["readThread"]>>(async (request) =>
      request.display?.resource === "accounting"
        ? owner.readAccounting(request.display.turns ?? [])
        : owner.readPage(request.before),
    );
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      readThread,
    };

    const { result, unmount } = renderHook(
      () => useThreadSessionState({ desktopApi, thread: buildThread(1_000, true) }),
    );
    const settle = async () => {
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    };
    try {
      await settle();
      // Insert a completed row for an earlier turn that has no replay message
      // row in settled (only in retainedLiveEntriesRef / optimisticEntries),
      // then run 85 turns to trigger warm-observer prefix retirement.
      owner.turnIndexById.set("turn-only-live", 0);
      act(() => {
        result.current.upsertLiveTranscriptEntry({
          type: "activity",
          id: "live-only-earlier-turn",
          summary: "Background check completed",
          status: "completed",
          createdAt: owner.viewerNow(),
          details: [{ id: "live-only-earlier-turn:d", kind: "read", label: "Checked", status: "completed" }],
          turn: { id: "turn-only-live", status: "completed", completedAt: owner.viewerNow() },
        });
      });
      owner.ownerNow += 1_000;
      for (let i = 0; i < 85; i += 1) {
        act(() => {
          const turn = owner.startTurn();
          owner.turnIndexById.set(turn.id, turn.index + 1);
          owner.completeTurn(true);
        });
      }
      await settle();

      assertTranscriptInvariants("optimistic-only prefix retirement", result.current.entries, owner);
      const retiredIndex = result.current.entries.findIndex((entry) => entry.id === "live-only-earlier-turn");
      const firstLaterTurnIndex = result.current.entries.findIndex((entry) => entry.turn?.id === "turn-0");
      expect(retiredIndex).toBeGreaterThanOrEqual(0);
      expect(retiredIndex).toBeLessThan(firstLaterTurnIndex);
    } finally {
      unmount();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("preserves monotonic turn order across paginated reads, live reasoning, and reconnects", async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArbitrary, (scenario) => replayScenario(scenario)),
      { numRuns: 5 },
    );
  });
});
